import Foundation
import Observation

/// One thing that a person started: it goes on, ends, or says why it did not happen. A view disables its
/// button by `isRunning` and shows `failure`:
///
///     Button("Restart") { work.run { try await service.perform(.restart) } }.disabled(work.isRunning)
@MainActor @Observable
final class StitchWork {
    private(set) var isRunning = false
    /// It stays until the next start, or until the app takes it away.
    var failure: String?
    /// How this app says a failure to the person. Set it once, when the app starts; until then an error
    /// speaks for itself.
    static var words: (any Error) -> String = { $0.localizedDescription }
    @ObservationIgnored private let words: ((any Error) -> String)?
    @ObservationIgnored private var task: Task<Void, Never>?

    /// `words` are for a place that says a failure in another way than the rest of the app.
    init(words: ((any Error) -> String)? = nil) { self.words = words }

    /// A second start while the first one goes on does nothing. `then` comes only after a success. A
    /// `CancellationError`, as from a person who did not agree, is no failure.
    func run(
        _ work: @escaping @MainActor () async throws -> Void,
        then: @escaping @MainActor () -> Void = {}
    ) {
        guard !isRunning else { return }
        (isRunning, failure) = (true, nil)
        task = Task {
            do {
                try await work()
                isRunning = false
                if !Task.isCancelled { then() }
            } catch {
                isRunning = false
                if !Task.isCancelled, !(error is CancellationError) { failure = (words ?? Self.words)(error) }
            }
        }
    }

    /// Whoever waited for it is gone.
    func cancel() { task?.cancel() }
}
