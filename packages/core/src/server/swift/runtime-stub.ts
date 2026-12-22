/** Typed answers in place of a server, for previews and tests: a transport, so nothing else changes. */

import { swiftText } from './source';

/** The part every client has. */
export const runtimeStub = swiftText(String.raw`/// Answers calls without a server.
///
///     let client = StitchClient(transport: StitchStubTransport()
///         .on(API.JobsService.list) { _ in .init(jobs: []) }
///         .on(API.JobsService.start) { _ in throw StitchServerError(status: 409, code: .conflict) })
public struct StitchStubTransport: StitchTransport {
    private var answers: [String: @Sendable (StitchRequest) async throws -> StitchResponse] = [:]

    public init() {}

    public func on<Output>(
        _ operation: StitchOperation<Output>,
        _ answer: @escaping @Sendable (StitchRequest) async throws -> Output
    ) -> Self {
        adding(operation.id) { StitchResponse(status: 200, body: try JSONEncoder().encode(await answer($0))) }
    }

    func adding(
        _ id: String, _ answer: @escaping @Sendable (StitchRequest) async throws -> StitchResponse
    ) -> Self {
        var copy = self
        copy.answers[id] = answer
        return copy
    }

    public func send(_ request: StitchRequest) async throws -> StitchResponse {
        guard let answer = answers[request.operation] else {
            throw StitchClientError.invalidRequest("no stub for \(request.operation)")
        }
        do {
            return try await answer(request)
        } catch let refusal as StitchServerError {
            // A refused call always has a status; the server's own default is 500.
            throw StitchClientError.server(refusal.answered)
        }
    }
}

extension StitchServerError {
    fileprivate var answered: Self {
        StitchServerError(
            status: status ?? 500, code: code, message: message, retryable: retryable, hint: hint,
            details: details, requestId: requestId)
    }
}
`);

/** The part a client with streams adds. */
export const runtimeStubStreams = swiftText(String.raw`
extension StitchStubTransport {
    /// The stream sends the items and ends.
    public func on<Item>(
        _ operation: StitchStreamOperation<Item>,
        _ items: @escaping @Sendable (StitchRequest) async throws -> [Item]
    ) -> Self {
        on(operation) { request in
            let items = try await items(request)
            return AsyncThrowingStream { continuation in
                for item in items { continuation.yield(item) }
                continuation.finish()
            }
        }
    }

    /// The stream sends what this one yields: it may stay open, and a \`StitchServerError\`
    /// it throws arrives as the server's own error frame.
    public func on<Item>(
        _ operation: StitchStreamOperation<Item>,
        _ items: @escaping @Sendable (StitchRequest) async throws -> AsyncThrowingStream<Item, any Error>
    ) -> Self {
        adding(operation.id) { request in
            let source = StitchStubStream(try await items(request), envelope: operation.rules.envelope)
            return StitchResponse(status: 200, body: StitchPull.stream { try await source.next() })
        }
    }
}

private final class StitchStubStream<Item: Codable & Sendable>: @unchecked Sendable {
    private var items: AsyncThrowingStream<Item, any Error>.AsyncIterator
    private let envelope: Bool
    private var ended = false

    init(_ items: AsyncThrowingStream<Item, any Error>, envelope: Bool) {
        self.items = items.makeAsyncIterator()
        self.envelope = envelope
    }

    func next() async throws -> Data? {
        guard !ended else { return nil }
        do {
            if let item = try await items.next() {
                let json = try JSONEncoder().encode(item)
                return line(envelope ? Data(#"{"type":"data","data":"#.utf8) + json + Data("}".utf8) : json)
            }
        } catch let refusal as StitchServerError where envelope {
            ended = true
            return line(try JSONEncoder().encode(StitchStubRefusal(refusal)))
        }
        ended = true
        return envelope ? line(Data(#"{"type":"end"}"#.utf8)) : nil
    }

    private func line(_ json: Data) -> Data { json + Data([0x0A]) }
}

private struct StitchStubRefusal: Encodable {
    struct Body: Encodable {
        let code: StitchServerError.Code
        let message: String
        let retryable: Bool?
        let hint: String?
        let details: StitchJSON?
    }
    let type = "error"
    let error: Body

    init(_ refusal: StitchServerError) {
        error = Body(
            code: refusal.code, message: refusal.message, retryable: refusal.retryable,
            hint: refusal.hint, details: refusal.details)
    }
}
`);
