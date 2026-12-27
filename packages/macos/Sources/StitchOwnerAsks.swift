/// The app's side of a question that only the owner may answer: a command asked the service for something,
/// and the service asks here. `createMacosOwnerAsks` of `stitchkit/service-host/macos` is the other side.
///
/// How the question arrives and how the person is asked is the app's:
///
///     let owner = StitchOwnerAsks { ask in
///         try await StitchOwnerCheck.pass(reason: ask.reason)
///     } tell: { ask, answer in
///         _ = try await client.ownerAsks.answer(
///             input: .init(id: ask.id, answer: .init(rawValue: answer.rawValue)))
///     }
///     asks = StitchFeed {
///         for try await live in client.ownerAsks.followAsks(apply: { $0 = $1 }) {
///             // What is not current is not asked: the service may have taken it back.
///             guard case .current(let state) = live else { continue }
///             owner.receive(state.ask.map { .init(id: $0.id, reason: $0.reason) })
///         }
///     }
@MainActor
final class StitchOwnerAsks {
    struct Detail: Equatable, Sendable {
        var label: String
        var value: String
    }
    struct Ask: Equatable, Sendable {
        var id: String
        /// What macOS shows after the name of the app: “Home wants to <reason>”.
        var reason: String
        /// For an app that shows a window of its own first.
        var details: [Detail] = []
    }
    enum Answer: String, Sendable {
        case confirmed, declined
        /// macOS could not ask, so the person said nothing.
        case failed
    }

    /// Whether a person is asked now. An app that replaces itself while it runs waits for it.
    var isAsking: Bool { current != nil }

    private let pass: @MainActor (Ask) async throws -> Bool
    private let tell: @MainActor (Ask, Answer) async throws -> Void
    private var current: String?
    private var task: Task<Void, Never>?
    /// The service names an answered question until it has taken the answer.
    private var answered: String?

    /// `pass` asks the person, and ends when its task is cancelled: the question was taken back.
    init(
        pass: @escaping @MainActor (Ask) async throws -> Bool,
        tell: @escaping @MainActor (Ask, Answer) async throws -> Void
    ) {
        (self.pass, self.tell) = (pass, tell)
    }

    /// The question that stands now, or nil when there is none. The same one is not asked twice, and one
    /// whose answer did not reach the service is asked again.
    func receive(_ ask: Ask?) {
        guard ask?.id != current else { return }
        task?.cancel()
        current = nil
        guard let ask, ask.id != answered else { return }
        current = ask.id
        task = Task { [task] in
            // The window of the question before closes first: never two over each other.
            await task?.value
            if !Task.isCancelled { await answer(ask) }
            if current == ask.id { current = nil }
        }
    }

    /// Closes the question without an answer, for an app that ends or hands over.
    func stop() { receive(nil) }

    private func answer(_ ask: Ask) async {
        let answer: Answer
        do { answer = try await pass(ask) ? .confirmed : .declined } catch { answer = .failed }
        // Taken back while the person looked at it: nobody waits for an answer.
        guard !Task.isCancelled else { return }
        do {
            try await tell(ask, answer)
            answered = ask.id
        } catch {
            // The line was lost. The service still has the question and says so on the next one.
        }
    }
}
