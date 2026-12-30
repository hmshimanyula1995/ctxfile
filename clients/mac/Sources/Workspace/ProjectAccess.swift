import SwiftUI

/// How far agents may go in a project when you ask something in the workspace. Each project has its own.
enum ProjectAccess: String, Codable, CaseIterable, Identifiable, Sendable {
    case talk, read, edit, full
    var id: String { rawValue }
    var title: String {
        switch self {
        case .talk: "Only this thread"
        case .read: "Read files"
        case .edit: "Change files"
        case .full: "Full agent"
        }
    }
    var symbol: String {
        switch self {
        case .talk: "text.bubble"
        case .read: "eye"
        case .edit: "pencil"
        case .full: "bolt"
        }
    }
    var changesFiles: Bool { self == .edit || self == .full }
    private static let noUndo = "This can’t be undone, because the project is too large for that."
    /// What the person agrees to with "Send".
    func explanation(for lead: String, in folder: String, undo: Bool = true) -> String? {
        switch self {
        case .talk: nil
        case .read: "\(lead) can read files in \(folder)."
        case .edit: "\(lead) can read and change files in \(folder). " + (undo ? "You can undo it afterwards." : Self.noUndo)
        case .full: "\(lead) can change files in \(folder) and use the tools and rules you set up in its client. " + (undo ? "You can undo changes to files, but not what a command did elsewhere." : Self.noUndo)
        }
    }
}

/// What a request may do with a project. Without one, an agent sees nothing but the text.
struct ProjectWork: Codable, Equatable, Sendable {
    let root: String
    let access: ProjectAccess
}

struct FileChange: Codable, Equatable, Identifiable, Sendable {
    enum Kind: String, Codable, Sendable { case added, changed, removed }
    let path: String
    let kind: Kind
    var id: String { path }
}

/// What an agent changed in a project, and how to take it back.
struct FileChanges: Codable, Equatable, Sendable {
    let root: String
    let checkpoint: UUID
    /// The first ones, when there are very many.
    let files: [FileChange]
    var total: Int? = nil
    var undone: Bool? = nil
    /// How many the last undo or redo had to leave as they were.
    var left: Int? = nil
    var count: Int { total ?? files.count }
    var amount: String { count == 1 ? "1 file" : "\(count) files" }
    var isPartial: Bool { (left ?? 0) > 0 }
    var title: String {
        guard let undone else { return "Changed " + amount }
        let part = isPartial ? "\(count - (left ?? 0)) of \(amount)" : amount
        return undone ? "Changes to \(part) undone" : isPartial ? "Changes to \(part) redone" : "Changed " + amount
    }
}

extension WorkspaceModel {
    /// For the project of this thread.
    var access: ProjectAccess {
        get { place.flatMap { projectAccess[$0] } ?? .talk }
        set {
            guard let place, !locked else { return }
            projectAccess[place] = newValue == .talk ? nil : newValue
            preferences.set(projectAccess.mapValues(\.rawValue), forKey: "projectAccess")
        }
    }
    /// Where the project really is. Should its folder become a link to another one, nothing is allowed there.
    private var place: String? { root.map(Bridge.physicalRoot) }
    var projectWork: ProjectWork? {
        guard let place, access != .talk else { return nil }
        return ProjectWork(root: place, access: access)
    }

    func loadAccess() {
        let saved = preferences.dictionary(forKey: "projectAccess") as? [String: String] ?? [:]
        projectAccess = saved.compactMapValues(ProjectAccess.init)
    }

    /// What each participant can do in the project, for the review before sending. An API connection has no way in.
    var accessReview: [String] {
        guard let work = projectWork else { return [] }
        let folder = URL(fileURLWithPath: work.root).lastPathComponent
        let inside = participants.filter { !useAPI.contains($0) }
        let helpers = inside.filter { $0 != lead }.map(\.name)
        let own = lead.flatMap { inside.contains($0) ? work.access.explanation(for: $0.name, in: folder, undo: !unprotected.contains(work.root)) : nil }
        return [own, helpers.isEmpty ? nil : ProjectAccess.read.explanation(for: helpers.joined(separator: " and "), in: folder)].compactMap { $0 }
    }

    /// Sets the project's files aside before an agent changes any. When there are too many the person hears it
    /// first, and only the next try goes on without. After any other trouble nothing is changed at all.
    func protect(_ work: ProjectWork?, using run: @escaping ClientRun) async throws -> UUID? {
        guard let work, work.access.changesFiles else { return nil }
        let checkpoint: UUID?
        do { checkpoint = try await run(Request(action: "checkpoint", root: work.root)).checkpoint } catch WorkspaceFailure.busy {
            throw WorkspaceFailure.busy
        } catch {
            if Task.isCancelled {
                // The copies may have been finished, and only their number got lost with the stop. Asking what changed
                // since frees the project, whatever the number.
                let request = Request(action: "changes", root: work.root, checkpoint: UUID())
                _ = await Task { try? await run(request) }.value
                throw CancellationError()
            }
            throw WorkspaceFailure.noCheckpoint
        }
        if Task.isCancelled {
            // The project is taken from the copies on until its changes are listed, and others wait for it.
            _ = await changes(since: checkpoint, in: work, using: run)
            throw CancellationError()
        }
        if checkpoint == nil, unprotected.insert(work.root).inserted { throw WorkspaceFailure.noUndo }
        return checkpoint
    }

    /// Also after a stop: what was changed until then can be taken back as well.
    func changes(since checkpoint: UUID?, in work: ProjectWork?, using run: @escaping ClientRun) async -> FileChanges? {
        guard let checkpoint, let work else { return nil }
        let request = Request(action: "changes", root: work.root, checkpoint: checkpoint)
        guard let reply = await Task(operation: { try? await run(request) }).value, let files = reply.changes else {
            // Silence would read as "nothing changed".
            notice = WorkspaceFailure.changesUnknown.message
            return nil
        }
        return files.isEmpty ? nil : FileChanges(root: work.root, checkpoint: checkpoint, files: files, total: reply.changed)
    }

    /// Takes back what an agent changed for this message, or does it again.
    @discardableResult
    func toggleChanges(_ id: UUID, again: Bool? = nil, using run: @escaping ClientRun = Bridge.run) -> Task<Void, Never>? {
        guard !locked, let changes = active.messages.first(where: { $0.id == id })?.changes else { return nil }
        let again = again ?? (changes.undone == true)
        busy = true
        return Task {
            defer { busy = false }
            do {
                let request = Request(action: "restore", root: changes.root, checkpoint: changes.checkpoint, again: again ? true : nil)
                let reply = try await run(request)
                let (kept, lost) = (reply.kept ?? [], reply.lost ?? [])
                if kept.count + lost.count < changes.count, let index = active.messages.firstIndex(where: { $0.id == id }) {
                    active.messages[index].changes?.undone = !again
                    active.messages[index].changes?.left = kept.count + lost.count
                    persist()
                }
                let said = [
                    kept.isEmpty ? nil : "These files were changed again since, so they stay as they are: " + Self.few(kept),
                    lost.isEmpty ? nil : "Of these files there is no copy, because they were too large: " + Self.few(lost),
                ].compactMap { $0 }
                if !said.isEmpty { notice = said.joined(separator: " ") }
            } catch { report(error, fallback: .undo) }
        }
    }

    private static func few(_ names: [String]) -> String {
        names.prefix(5).joined(separator: ", ") + (names.count > 5 ? " and \(names.count - 5) more." : ".")
    }
}

/// Chooses how far agents may go in the project.
struct AccessControl: View {
    @Bindable var model: WorkspaceModel
    @State private var confirming = false

    var body: some View {
        Menu {
            // Swift 6.3.3 crashes on the Mac when the method itself is handed over here instead of a closure.
            Picker("Agents may", selection: Binding(get: { model.access }, set: { choose($0) })) {
                ForEach(ProjectAccess.allCases) { item in Label(item.title, systemImage: item.symbol).tag(item) }
            }.pickerStyle(.inline)
        } label: {
            Label(model.access.title, systemImage: model.access.symbol)
        }
        .fixedSize().help("How far agents may go in this project").accessibilityLabel("Agents may: " + model.access.title)
        .confirmationDialog("Let agents work here with your own tools?", isPresented: $confirming) {
            Button("Allow in this project") { model.access = .full }
        } message: {
            Text("Claude Code and Codex then use the skills, servers and rules you set up in them. What you allowed there is allowed here, and everything else is refused. What the project brings along doesn’t run. Other agents can change files.")
        }
    }

    private func choose(_ access: ProjectAccess) {
        if access == .full { confirming = model.access != .full } else { model.access = access }
    }
}

/// The files an agent changed, with the way back.
struct ChangedFiles: View {
    let model: WorkspaceModel
    let message: UUID
    let changes: FileChanges
    @State private var expanded = false
    @State private var showsAll = false
    @State private var confirming = false

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            DisclosureGroup(isExpanded: $expanded) {
                VStack(alignment: .leading, spacing: 5) {
                    ForEach(changes.files.prefix(showsAll ? changes.files.count : 50)) { file in
                        Label(file.path, systemImage: symbol(file.kind)).lineLimit(1).truncationMode(.middle)
                            .accessibilityLabel(file.path + ", " + file.kind.rawValue)
                    }
                    if !showsAll, changes.files.count > 50 {
                        Button("Show \(changes.files.count - 50) more") { showsAll = true }.buttonStyle(.link)
                    } else if changes.count > changes.files.count {
                        Text("and \(changes.count - changes.files.count) more")
                    }
                }.font(.callout).foregroundStyle(.secondary).padding(.top, 6).frame(maxWidth: .infinity, alignment: .leading)
            } label: {
                Text(changes.title).font(.callout.weight(.medium))
            }
            // With some of the files left as they were, there is still something to do either way.
            if changes.undone != true || changes.isPartial {
                Button("Undo", systemImage: "arrow.uturn.backward") { confirming = true }
                    .disabled(model.locked).help("Put these files back as they were")
            }
            if changes.undone == true || changes.isPartial {
                Button("Redo", systemImage: "arrow.uturn.forward") { model.toggleChanges(message, again: true) }
                    .disabled(model.locked).help("Bring these changes back")
            }
        }
        // ctxfile knows what changed in that time, and not by whom.
        .confirmationDialog("Put \(changes.amount) back?", isPresented: $confirming) {
            Button("Undo changes") { model.toggleChanges(message, again: false) }
        } message: {
            Text("This takes back every change in the list, also ones that you or another program made while the agent worked. Files changed again since then stay as they are.")
        }
    }

    private func symbol(_ kind: FileChange.Kind) -> String {
        switch kind {
        case .added: "plus"
        case .changed: "pencil"
        case .removed: "minus"
        }
    }
}
