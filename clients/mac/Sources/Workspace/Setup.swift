import AppKit
import SwiftUI

/// What a provider's client is being set up with right now.
enum SetupStep: Equatable, Sendable {
    case installing, signingIn
}

extension Agent {
    /// Where the provider's own installer comes from, for the ones ctxfile can run. The engine has the same list.
    var installerHost: String? {
        switch self {
        case .chatgpt: "chatgpt.com"
        case .claude: "claude.ai"
        default: nil
        }
    }
    /// These open the browser by themselves. The others need their own window in Terminal.
    var signsInByBrowser: Bool { self == .chatgpt }
}

extension WorkspaceModel {
    /// Installs the client if it isn't there yet, then lets it sign in. One click for both.
    @discardableResult
    func setUp(
        _ agent: Agent, using run: @escaping ClientRun = Bridge.run,
        open: @escaping (URL) throws -> Bool = { NSWorkspace.shared.open($0) }
    ) -> Task<Void, Never>? {
        guard setup[agent] == nil, !locked, let status = accounts[agent] else { return nil }
        if status == .missing, agent.installerHost == nil { return nil }
        setupProblems[agent] = nil
        limits[agent] = nil
        setup[agent] = status == .missing ? .installing : .signingIn
        let task = Task {
            defer {
                setup[agent] = nil
                setupTasks[agent] = nil
            }
            do {
                if status == .missing {
                    _ = try await run(Request(action: "install", agent: agent))
                    await refreshWhenFree(using: run)
                    try Task.checkCancellation()
                    guard accounts[agent] != .missing else { throw WorkspaceFailure.install }
                    // An earlier sign-in is still there after the client was removed.
                    if accounts[agent] == .ready { return }
                    setup[agent] = .signingIn
                }
                if agent.signsInByBrowser {
                    _ = try await run(Request(action: "signIn", agent: agent))
                    await refreshWhenFree(using: run)
                } else if let terminal = signIn(agent, using: run, open: open) {
                    await withTaskCancellationHandler { await terminal.value } onCancel: { terminal.cancel() }
                }
                try Task.checkCancellation()
                await refreshLimits(of: agent, using: run)
            } catch {
                if !Task.isCancelled { setupProblems[agent] = error as? WorkspaceFailure ?? .client }
            }
        }
        setupTasks[agent] = task
        return task
    }

    func cancelSetup(_ agent: Agent) { setupTasks[agent]?.cancel() }

    /// Waits for a running check or answer, so that this one isn't left out.
    func refreshWhenFree(using run: ClientRun) async {
        let deadline = ContinuousClock.now + .seconds(600)
        while checking || locked {
            guard ContinuousClock.now < deadline else { return }
            do { try await Task.sleep(for: .milliseconds(500)) } catch { return }
        }
        guard !Task.isCancelled else { return }
        await refreshAccounts(using: run)
    }

    /// Asks the clients that can say, or one of them. This uses nothing of the plan, but the client contacts its provider.
    func refreshLimits(of agent: Agent? = nil, using run: ClientRun = Bridge.run) async {
        learn(try? await run(Request(action: "limits", agent: agent)).limits)
    }

    func learn(_ known: [String: PlanLimits]?) {
        for (name, plan) in known ?? [:] {
            if let agent = Agent(rawValue: name) { limits[agent] = plan }
        }
    }

    /// Says when the plan can be used again, if the client told.
    func explain(_ reason: WorkspaceFailure, for agent: Agent) -> String {
        guard reason == .limit, let back = limits[agent]?.current()?.returns else { return reason.message }
        return "Your plan’s limit is reached until \(back.clock())."
    }

    /// Who could answer instead of an agent that has nothing left. The question is still in the draft.
    func standIn(for agent: Agent) -> Agent? {
        guard limited == agent, failures[agent] != nil, mode != .api,
            !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        else { return nil }
        return Agent.web.first {
            $0 != agent && accounts[$0] == .ready && !useAPI.contains($0) && limits[$0]?.current()?.reached != true
        }
    }

    /// Passes the question on, together with the thread so far.
    func askInstead(_ agent: Agent) {
        guard !locked, available(agent) else { return }
        chooseLead(agent)
        submitAccountTurn()
    }
}

/// How full each window of a plan is.
struct PlanMeters: View {
    let limits: PlanLimits

    var body: some View {
        HStack(spacing: 16) {
            ForEach(Array(limits.windows.enumerated()), id: \.offset) { _, window in meter(window) }
            if limits.reached {
                Text(limits.returns.map { "Limit reached until " + $0.clock() } ?? "Limit reached")
                    .foregroundStyle(Color.warning)
            }
        }.font(.caption)
    }

    private func meter(_ window: PlanWindow) -> some View {
        let reset = window.reset.map { "Starts over " + $0.clock() + "." } ?? ""
        return HStack(spacing: 6) {
            Text(window.name).foregroundStyle(.secondary)
            ZStack(alignment: .leading) {
                Capsule().fill(Color.ink.opacity(0.12))
                Capsule().fill(window.used >= 80 ? Color.warning : Color.accent)
                    .frame(width: 56 * CGFloat(min(100, window.used)) / 100)
            }.frame(width: 56, height: 4)
            Text("\(window.used)%").monospacedDigit().foregroundStyle(.secondary)
        }
        .help("\(window.used)% used. " + reset)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(window.name): \(window.used)% used. " + reset)
    }
}
