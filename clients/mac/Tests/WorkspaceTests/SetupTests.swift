import Foundation
import Testing
@testable import Workspace

/// Plays the engine: a client that is missing until it was installed, and signed out until it signed in.
private actor Engine {
    private var status: AccountStatus
    private let failure: (action: String, error: WorkspaceFailure)?
    private let later: AccountStatus
    private(set) var calls: [String] = []
    private(set) var about: Agent?
    let plan: PlanLimits?

    init(_ status: AccountStatus = .missing, installed: AccountStatus = .signIn, failing: (action: String, error: WorkspaceFailure)? = nil, plan: PlanLimits? = nil) {
        self.status = status
        later = installed
        failure = failing
        self.plan = plan
    }

    func run(_ request: Request) throws -> Reply {
        calls.append(request.action)
        if request.action == "limits" { about = request.agent }
        if let failure, failure.action == request.action { throw failure.error }
        switch request.action {
        case "install": status = later
        case "signIn": status = .ready
        case "login": return Reply(text: "/usr/bin/true")
        case "accounts": return Reply(accounts: ["chatgpt": status, "claude": status])
        case "limits": return Reply(limits: plan.map { ["chatgpt": $0] })
        default: throw WorkspaceFailure.invalid
        }
        return Reply()
    }
}

private struct SetupFixture: Decodable {
    struct Call: Decodable { let action: String; var agent: String? }
    let installers: [String: String]
    let browser: [String]
    let requests: [Call]
    let limited: Reply
}

private func fixture() throws -> SetupFixture {
    let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().appending(path: "Fixtures/setup.json")
    return try JSONDecoder().decode(SetupFixture.self, from: Data(contentsOf: file))
}

private let noon = Date(timeIntervalSince1970: 1_798_632_000)
private func window(_ used: Int, minutes: Int? = 300, in hours: Double? = nil, from now: Date = .now) -> PlanWindow {
    PlanWindow(minutes: minutes, used: used, resets: hours.map { now.addingTimeInterval($0 * 3600).timeIntervalSince1970 })
}

// The engine's tests read the same file, so a change on either side fails on both.
@Test func setupMatchesTheEngine() throws {
    let fixture = try fixture()
    for agent in Agent.web {
        #expect(agent.installerHost == fixture.installers[agent.rawValue])
        #expect(agent.signsInByBrowser == fixture.browser.contains(agent.rawValue))
    }
    #expect(fixture.limited.failure == .limit)
    let plan = try #require(fixture.limited.limits?["claude"])
    #expect(plan.reached && plan.windows.map(\.used) == [100, 4])
    #expect(plan.returns == Date(timeIntervalSince1970: 1_798_650_600))
}

@Test @MainActor func oneClickInstallsSignsInAndShowsThePlan() async throws {
    let model = WorkspaceModel()
    model.accounts = [.chatgpt: .missing]
    let plan = PlanLimits(windows: [window(23, in: 2)], reached: false)
    let engine = Engine(plan: plan)
    let task = try #require(model.setUp(.chatgpt, using: { try await engine.run($0) }) { _ in
        Issue.record("The browser is enough for this one")
        return false
    })
    #expect(model.setup[.chatgpt] == .installing)
    #expect(model.setUp(.chatgpt, using: { try await engine.run($0) }) == nil)
    await task.value
    #expect(await engine.calls == ["install", "accounts", "signIn", "accounts", "limits"])
    // Setting up one agent asks nothing of the others.
    #expect(await engine.about == .chatgpt)
    #expect(model.accounts[.chatgpt] == .ready && model.limits[.chatgpt] == plan)
    #expect(model.setup.isEmpty && model.setupProblems.isEmpty && !model.locked)
}

@Test @MainActor func anEarlierSignInIsUsedAgain() async throws {
    let model = WorkspaceModel()
    model.accounts = [.chatgpt: .missing]
    let engine = Engine(installed: .ready)
    await model.setUp(.chatgpt, using: { try await engine.run($0) })?.value
    #expect(await engine.calls == ["install", "accounts"])
    #expect(model.accounts[.chatgpt] == .ready && model.setup.isEmpty)
}

@Test @MainActor func claudeSignsInInItsOwnWindow() async throws {
    let model = WorkspaceModel()
    model.accounts = [.claude: .missing]
    let engine = Engine()
    var opened = 0
    await model.setUp(.claude, using: { try await engine.run($0) }) { script in
        opened += 1
        try FileManager.default.removeItem(at: script)
        return true
    }?.value
    #expect(opened == 1)
    #expect(await engine.calls == ["install", "accounts", "login", "accounts", "limits"])
}

@Test @MainActor func setupProblemsStayWithTheAgent() async throws {
    let model = WorkspaceModel()
    model.accounts = [.chatgpt: .missing, .gemini: .missing]
    let broken = Engine(failing: ("install", .install))
    await model.setUp(.chatgpt, using: { try await broken.run($0) })?.value
    #expect(await broken.calls == ["install"])
    #expect(model.setupProblems == [.chatgpt: .install] && model.setup.isEmpty && model.notice == nil)

    let closed = Engine(.missing, failing: ("signIn", .signIn))
    await model.setUp(.chatgpt, using: { try await closed.run($0) })?.value
    #expect(model.setupProblems == [.chatgpt: .signIn])
    #expect(model.setUp(.gemini, using: { try await closed.run($0) }) == nil)

    // Solved in Terminal instead.
    let elsewhere = Engine(.ready)
    await model.refreshAccounts(using: { try await elsewhere.run($0) })
    #expect(model.setupProblems.isEmpty)
}

@Test @MainActor func cancellingSetupLeavesNoTrace() async throws {
    let model = WorkspaceModel()
    model.accounts = [.chatgpt: .signIn]
    let slow: ClientRun = { _ in
        try await Task.sleep(for: .seconds(60))
        return Reply()
    }
    let task = try #require(model.setUp(.chatgpt, using: slow))
    #expect(model.setup[.chatgpt] == .signingIn)
    model.cancelSetup(.chatgpt)
    await task.value
    #expect(model.setup.isEmpty && model.setupProblems.isEmpty && model.notice == nil && !model.locked)
}

@Test @MainActor func aPlanIsForgottenWithItsAccount() async throws {
    let model = WorkspaceModel()
    let plan = PlanLimits(windows: [window(100, in: 2)], reached: true)
    model.limits = [.chatgpt: plan, .claude: plan]
    let signedOut = Engine(.signIn)
    await model.refreshAccounts(using: { try await signedOut.run($0) })
    #expect(model.limits.isEmpty)
}

@Test func windowsThatStartedOverSayNothing() throws {
    let plan = PlanLimits(windows: [window(100, in: 1, from: noon), window(40, minutes: 10_080, in: 90, from: noon)], reached: true)
    #expect(plan.current(at: noon) == plan)
    #expect(plan.returns == noon.addingTimeInterval(3600))
    let later = try #require(plan.current(at: noon.addingTimeInterval(7200)))
    #expect(!later.reached && later.windows.map(\.used) == [40] && later.returns == nil)
    #expect(plan.current(at: noon.addingTimeInterval(400_000)) == nil)
    // Both are full, so the later one counts. One that doesn't say leaves the time open.
    #expect(PlanLimits(windows: [window(100, in: 1, from: noon), window(100, in: 9, from: noon)], reached: true).returns == noon.addingTimeInterval(32_400))
    #expect(PlanLimits(windows: [window(100, in: 1, from: noon), window(100)], reached: true).returns == nil)
    #expect([300, 60, 1440, 10_080, 43_200, 45, nil].map { window(0, minutes: $0).name } == ["5 hours", "Hour", "Day", "Week", "30 days", "45 min", "Plan"])
}

@Test @MainActor func anotherAgentTakesOverWhenThePlanIsUsedUp() async throws {
    let model = WorkspaceModel()
    model.accounts = [.chatgpt: .signIn, .claude: .ready, .gemini: .ready, .grok: .installed]
    model.limits[.gemini] = PlanLimits(windows: [window(100, in: 3)], reached: true)
    model.active.lead = .claude
    model.draft = "What next?"
    let used = PlanLimits(windows: [window(100, in: 2)], reached: true)
    await model.beginTurn(question: "What next?") { _ in Reply(limits: ["claude": used], error: "limit") }?.value
    let back = try #require(used.returns)
    #expect(model.failures[.claude] == "Your plan’s limit is reached until \(back.clock()).")
    #expect(model.limits[.claude] == used)
    // Gemini is used up as well, ChatGPT is signed out, and Grok doesn't say who pays.
    #expect(model.standIn(for: .claude) == nil)
    model.accounts[.chatgpt] = .ready
    #expect(model.standIn(for: .claude) == .chatgpt)
    #expect(model.draft == "What next?")
    model.draft = " "
    #expect(model.standIn(for: .claude) == nil)
}

@Test @MainActor func otherFailuresOfferNoStandIn() async throws {
    let model = WorkspaceModel()
    model.accounts = [.claude: .ready, .chatgpt: .ready]
    model.active.lead = .claude
    model.draft = "What next?"
    await model.beginTurn(question: "What next?") { _ in throw WorkspaceFailure.client }?.value
    #expect(model.failures[.claude] == WorkspaceFailure.client.message)
    #expect(model.standIn(for: .claude) == nil)
}
