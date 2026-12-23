/** Following a live feed: the state kept current over a stream that may break. */

import { swiftText } from './source';

export const runtimeFeed =
  swiftText(String.raw`/// What is known of a state that is followed.
public enum StitchLive<State: Sendable>: Sendable {
    /// The state as the service has it now.
    case current(State)
    /// The service is not reached. The last state it gave, or \`nil\` before the first: show it as old.
    case stale(State?)

    public var state: State? {
        switch self {
        case .current(let state): state
        case .stale(let state): state
        }
    }

    public var isCurrent: Bool {
        if case .current = self { true } else { false }
    }
}

struct StitchFeedPlace: Sendable {
    let epoch: String
    let seq: Int64
}

enum StitchFeedStep<State: Sendable, Change: Sendable>: Sendable {
    case state(State, StitchFeedPlace)
    case change(Change, StitchFeedPlace)
}

extension StitchClientError {
    /// An answer another attempt would repeat.
    fileprivate var isFinal: Bool {
        switch self {
        case .server(let refusal):
            if let retryable = refusal.retryable { return !retryable }
            guard let status = refusal.status else { return false }
            return (400..<500).contains(status) && status != 408 && status != 429
        case .http(let status):
            return (400..<500).contains(status) && status != 408 && status != 429
        case .invalidRequest, .undecodable:
            return true
        default:
            return false
        }
    }
}

extension StitchClient {
    /// Only the newest state waits for a slow reader. The connection ends with the stream.
    static func follow<Item: Sendable, State: Sendable, Change: Sendable>(
        _ open: @escaping @Sendable () -> AsyncThrowingStream<Item, any Error>,
        step: @escaping @Sendable (Item) -> StitchFeedStep<State, Change>?,
        apply: @escaping @Sendable (inout State, Change) throws -> Void
    ) -> AsyncThrowingStream<StitchLive<State>, any Error> {
        AsyncThrowingStream(bufferingPolicy: .bufferingNewest(1)) { continuation in
            let task = Task {
                var held: State?
                var pause = 0.05
                while !Task.isCancelled {
                    // The place is of one connection: the first item of the next one is the state.
                    var place: StitchFeedPlace?
                    do {
                        items: for try await item in open() {
                            switch step(item) {
                            case .state(let state, let at):
                                held = state
                                place = at
                            case .change(let change, let at):
                                guard var state = held, let known = place, at.epoch == known.epoch,
                                    at.seq <= known.seq + 1
                                else { break items }
                                if at.seq <= known.seq { continue }
                                try apply(&state, change)
                                held = state
                                place = at
                            case nil:
                                break items
                            }
                            pause = 0.05
                            if let held { continuation.yield(.current(held)) }
                        }
                    } catch is CancellationError {
                        break
                    } catch let error as StitchClientError {
                        if error.isFinal {
                            continuation.finish(throwing: error)
                            return
                        }
                    } catch {
                        // What \`apply\` threw is the application's own.
                        continuation.finish(throwing: error)
                        return
                    }
                    if Task.isCancelled { break }
                    continuation.yield(.stale(held))
                    try? await Task.sleep(nanoseconds: UInt64(pause * Double.random(in: 0.8...1) * 1e9))
                    pause = min(pause * 2, 2)
                }
                continuation.finish()
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }
}
`);
