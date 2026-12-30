import Foundation
import Testing
@testable import Workspace

private let root = "/tmp/shop"
private let id = UUID(uuidString: "7E9B1C52-4C0D-4E6B-9F6A-2B1D3C4E5F60")!

/// Plays the engine and an agent that changes one file.
private actor Engine {
    private(set) var asked: [Request] = []
    var calls: [String] { asked.map(\.action) }
    private let checkpoint: UUID?
    private let changed: Int?
    private let kept: [String]
    private let lost: [String]?
    private let broken: String?
    private let failure: WorkspaceFailure
    private let pause: Bool
    private let answer: @Sendable (Request) async throws -> Reply

    init(checkpoint: UUID? = id, changed: Int? = nil, kept: [String] = [], lost: [String]? = nil, broken: String? = nil, failure: WorkspaceFailure = .undo, pause: Bool = false, answer: @escaping @Sendable (Request) async throws -> Reply = { _ in Reply(text: "Done") }) {
        self.checkpoint = checkpoint
        self.changed = changed
        self.kept = kept
        self.lost = lost
        self.broken = broken
        self.failure = failure
        self.pause = pause
        self.answer = answer
    }

    func run(_ request: Request) async throws -> Reply {
        asked.append(request)
        while pause, request.action == "checkpoint", !Task.isCancelled { await Task.yield() }
        if request.action == broken { throw failure }
        switch request.action {
        case "checkpoint":
            // Copying goes on to its end, whatever happens meanwhile.
            return Reply(checkpoint: checkpoint)
        case "changes": return Reply(changes: [FileChange(path: "cart.ts", kind: .changed)], changed: changed)
        case "restore": return Reply(kept: kept, lost: lost)
        case "subscription": return try await answer(request)
        default: return Reply()
        }
    }
}

@MainActor private func workspace(_ access: ProjectAccess, preferences: UserDefaults? = nil) throws -> WorkspaceModel {
    let store = try preferences ?? #require(UserDefaults(suiteName: "access-tests-" + UUID().uuidString))
    let model = WorkspaceModel(preferences: store)
    model.accounts = [.claude: .ready, .gemini: .ready]
    model.active = Conversation(root: root, lead: .claude)
    model.access = access
    model.draft = "Fix the cart"
    return model
}

// The engine's tests read the same file, so a change on either side fails on both.
@Test func accessMatchesTheEngine() throws {
    let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().appending(path: "Fixtures/access.json")
    let shared = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any])
    let folder = "/nowhere/shop"
    let requests = [
        Request(action: "subscription", agent: .claude, text: "Fix it", context: "", project: ProjectWork(root: folder, access: .full)),
        Request(action: "checkpoint", root: folder),
        Request(action: "changes", root: folder, checkpoint: id),
        Request(action: "restore", root: folder, checkpoint: id, again: true),
    ]
    let sent = try requests.map { try JSONSerialization.jsonObject(with: JSONEncoder().encode($0)) }
    #expect(NSArray(array: sent) == NSArray(array: try #require(shared["requests"] as? [Any])))
    let reply = try JSONDecoder().decode(Reply.self, from: JSONSerialization.data(withJSONObject: #require(shared["reply"])))
    #expect(reply.changes?.map(\.kind) == [.changed, .added, .removed])
}

@Test @MainActor func accessBelongsToTheProjectAndStays() throws {
    let store = try #require(UserDefaults(suiteName: "access-tests-" + UUID().uuidString))
    let model = try workspace(.edit, preferences: store)
    #expect(model.projectWork == ProjectWork(root: root, access: .edit))
    model.active = Conversation(root: "/tmp/other", lead: .claude)
    #expect(model.access == .talk && model.projectWork == nil)
    model.active = Conversation(lead: .claude)
    model.access = .full
    #expect(model.access == .talk && model.projectAccess == [root: .edit])

    let next = WorkspaceModel(preferences: store)
    next.loadAccess()
    #expect(next.projectAccess == [root: .edit])
}

@Test @MainActor func aFolderThatBecomesALinkLosesItsAccess() throws {
    let files = FileManager.default
    let base = files.temporaryDirectory.appending(path: "access-" + UUID().uuidString)
    let (project, other) = (base.appending(path: "shop"), base.appending(path: "other"))
    for folder in [project, other] { try files.createDirectory(at: folder, withIntermediateDirectories: true) }
    defer { try? files.removeItem(at: base) }
    let model = try workspace(.talk)
    model.active = Conversation(root: project.path, lead: .claude)
    model.access = .full
    #expect(model.projectWork == ProjectWork(root: Bridge.physicalRoot(project.path), access: .full))
    try files.removeItem(at: project)
    try files.createSymbolicLink(at: project, withDestinationURL: other)
    #expect(model.access == .talk && model.projectWork == nil)
}

@Test @MainActor func changesComeWithTheAnswerAndCanBeTakenBack() async throws {
    let model = try workspace(.edit)
    let engine = Engine()
    await model.beginTurn(question: "Fix the cart") { try await engine.run($0) }?.value
    #expect(await Array(engine.calls.prefix(3)) == ["checkpoint", "subscription", "changes"])
    #expect(await engine.asked[1].project == ProjectWork(root: root, access: .edit))
    let answer = try #require(model.active.messages.last)
    #expect(answer.text == "Done" && answer.changes?.files.map(\.path) == ["cart.ts"])
    #expect(answer.changes?.title == "Changed 1 file")

    await model.toggleChanges(answer.id) { try await engine.run($0) }?.value
    #expect(model.active.messages.last?.changes?.title == "Changes to 1 file undone")
    await model.toggleChanges(answer.id) { try await engine.run($0) }?.value
    #expect(model.active.messages.last?.changes?.undone == false && model.notice == nil && !model.locked)
    #expect(await engine.asked.suffix(2).map(\.again) == [nil, true])
}

@Test @MainActor func filesSomeoneChangedSinceAreNamed() async throws {
    let model = try workspace(.edit)
    let engine = Engine(kept: ["cart.ts"])
    await model.beginTurn(question: "Fix the cart") { try await engine.run($0) }?.value
    let answer = try #require(model.active.messages.last)
    await model.toggleChanges(answer.id) { try await engine.run($0) }?.value
    // Nothing was put back, so the button still says "Undo".
    #expect(model.active.messages.last?.changes?.undone == nil)
    #expect(model.notice?.contains("cart.ts") == true)
}

@Test @MainActor func whatWasOnlyPartlyPutBackSaysSo() async throws {
    let model = try workspace(.edit)
    let engine = Engine(changed: 5, kept: ["cart.ts"], lost: ["huge.bin"])
    await model.beginTurn(question: "Fix the cart") { try await engine.run($0) }?.value
    let answer = try #require(model.active.messages.last)
    await model.toggleChanges(answer.id) { try await engine.run($0) }?.value
    var changes = try #require(model.active.messages.last?.changes)
    #expect(changes.title == "Changes to 3 of 5 files undone" && changes.isPartial)
    let notice = try #require(model.notice)
    #expect(notice.contains("changed again since, so they stay as they are: cart.ts.") && notice.contains("too large: huge.bin."))
    // The rest can still go back, and what went back can return.
    await model.toggleChanges(answer.id, again: false) { try await engine.run($0) }?.value
    await model.toggleChanges(answer.id, again: true) { try await engine.run($0) }?.value
    #expect(await engine.asked.suffix(3).map(\.again) == [nil, nil, true])
    changes = try #require(model.active.messages.last?.changes)
    #expect(changes.title == "Changes to 3 of 5 files redone")
}

@Test @MainActor func onlyAnAgentWithoutTheProjectIsToldThatItSeesNothing() async throws {
    for (access, blind) in [(ProjectAccess.talk, true), (.read, false), (.edit, false)] {
        let model = try workspace(access)
        let engine = Engine()
        await model.beginTurn(question: "Fix the cart") { try await engine.run($0) }?.value
        let text = try #require(await engine.asked.first { $0.action == "subscription" }?.text)
        #expect(text.contains("Never claim to see unseen data") == blind)
    }
}

@Test @MainActor func aStopLeavesTheWayBack() async throws {
    let model = try workspace(.full)
    let engine = Engine { _ in
        try await Task.sleep(for: .seconds(60))
        return Reply(text: "Too late")
    }
    let task = try #require(model.beginTurn(question: "Fix the cart") { try await engine.run($0) })
    while await !engine.calls.contains("subscription") { try await Task.sleep(for: .milliseconds(5)) }
    model.stop()
    await task.value
    #expect(await engine.calls == ["checkpoint", "subscription", "changes"])
    let last = try #require(model.active.messages.last)
    #expect(last.source == "Unfinished" && last.changes?.checkpoint == id && last.text.contains("cart.ts"))
    #expect(model.failures[.claude] == WorkspaceFailure.cancelled.message && model.draft == "Fix the cart")
}

@Test @MainActor func aProjectThatAnotherAgentIsChangingIsLeftAlone() async throws {
    let model = try workspace(.edit)
    let engine = Engine(broken: "checkpoint", failure: .busy)
    await model.beginTurn(question: "Fix the cart") { try await engine.run($0) }?.value
    #expect(await engine.calls == ["checkpoint"])
    #expect(model.failures[.claude] == WorkspaceFailure.busy.message && model.draft == "Fix the cart")
}

@Test @MainActor func aStopRightAfterTheCopiesFreesTheProject() async throws {
    let model = try workspace(.edit)
    let engine = Engine(pause: true)
    let task = try #require(model.beginTurn(question: "Fix the cart") { try await engine.run($0) })
    while await !engine.calls.contains("checkpoint") { try await Task.sleep(for: .milliseconds(5)) }
    model.stop()
    await task.value
    #expect(await engine.calls == ["checkpoint", "changes"])
}

@Test @MainActor func aStopThatLosesTheAnswerFreesTheProjectToo() async throws {
    let model = try workspace(.edit)
    // As the bridge does when it was stopped while its helper ended.
    let engine = Engine(broken: "checkpoint", pause: true)
    let task = try #require(model.beginTurn(question: "Fix the cart") { try await engine.run($0) })
    while await !engine.calls.contains("checkpoint") { try await Task.sleep(for: .milliseconds(5)) }
    model.stop()
    await task.value
    #expect(await engine.calls == ["checkpoint", "changes"])
    #expect(model.notice == nil && model.failures[.claude] == WorkspaceFailure.cancelled.message)
}

@Test @MainActor func aProjectTooLargeForUndoSaysSoFirst() async throws {
    let model = try workspace(.edit)
    let engine = Engine(checkpoint: nil)
    await model.beginTurn(question: "Fix the cart") { try await engine.run($0) }?.value
    #expect(await engine.calls == ["checkpoint"])
    #expect(model.failures[.claude] == WorkspaceFailure.noUndo.message && model.draft == "Fix the cart")
    #expect(model.accessReview.first?.contains("can’t be undone") == true, "From now on every question says so")
    await model.beginTurn(question: "Fix the cart") { try await engine.run($0) }?.value
    #expect(await Array(engine.calls.prefix(3)) == ["checkpoint", "checkpoint", "subscription"])
    #expect(model.active.messages.last?.text == "Done" && model.active.messages.last?.changes == nil)
}

@Test @MainActor func withoutACopyNothingIsChanged() async throws {
    let model = try workspace(.edit)
    let engine = Engine(broken: "checkpoint")
    // However often it is sent: only a project that is too large goes on without undo.
    for _ in 0..<2 { await model.beginTurn(question: "Fix the cart") { try await engine.run($0) }?.value }
    #expect(await engine.calls == ["checkpoint", "checkpoint"])
    #expect(model.failures[.claude] == WorkspaceFailure.noCheckpoint.message && model.draft == "Fix the cart")
}

@Test @MainActor func changesThatCantBeListedAreSaid() async throws {
    let model = try workspace(.edit)
    let engine = Engine(broken: "changes")
    await model.beginTurn(question: "Fix the cart") { try await engine.run($0) }?.value
    #expect(model.active.messages.last?.text == "Done" && model.active.messages.last?.changes == nil)
    #expect(model.notice == WorkspaceFailure.changesUnknown.message)
}

@Test @MainActor func theReviewNamesEveryoneWhoCanReadTheProject() async throws {
    let model = try workspace(.edit)
    #expect(model.accessReview == [ProjectAccess.edit.explanation(for: "Claude", in: "shop")!])
    model.draft = "Fix the cart @Gemini"
    #expect(model.accessReview.count == 2 && model.accessReview[1] == "Gemini can read files in shop.")
    // The lead only gets the text, and its assistant still reads files.
    model.useAPI = [.claude]
    #expect(model.accessReview == ["Gemini can read files in shop."])
    model.access = .talk
    #expect(model.accessReview.isEmpty)
}

@Test @MainActor func lookingNeedsNoWayBackAndTalkingGetsNoProject() async throws {
    for (access, work) in [(ProjectAccess.read, ProjectWork(root: root, access: .read)), (.talk, nil)] {
        let model = try workspace(access)
        let engine = Engine()
        await model.beginTurn(question: "Look") { try await engine.run($0) }?.value
        let asked = await engine.asked
        #expect(asked.first?.action == "subscription" && asked.first?.project == work)
        #expect(!asked.contains { $0.action == "changes" })
    }
}

@Test func onlyTheLeadChangesFiles() async throws {
    let engine = Engine()
    let work = ProjectWork(root: root, access: .full)
    _ = try await LeadTurn(lead: .claude, team: [.gemini, .chatgpt], question: "Fix", context: "", tagged: true, project: work)
        .run { try await engine.run($0) }
    let asked = await engine.asked
    #expect(asked.count == 5)
    #expect(asked.filter { $0.agent != .claude }.allSatisfy { $0.project == ProjectWork(root: root, access: .read) })
    #expect(asked.last?.agent == .claude && asked.last?.project == work)
}

@Test func theLeadAnswersFromTheProjectAndNotFromItsPlan() async throws {
    let engine = Engine { request in Reply(text: request.project == nil ? #"{"answer":"A guess"}"# : "Seen") }
    let plain = try await LeadTurn(lead: .claude, team: [.gemini], question: "What is wrong?", context: "").run { try await engine.run($0) }
    #expect(plain.text == "A guess")
    let work = ProjectWork(root: root, access: .read)
    let answer = try await LeadTurn(lead: .claude, team: [.gemini], question: "What is wrong?", context: "", project: work)
        .run { try await engine.run($0) }
    #expect(answer.text == "Seen")
    #expect(await engine.asked.map(\.project) == [nil, nil, work])
}
