/** Calls of a named service instead of HTTP, over a connection the application brings. */

import { swiftText } from './source';

export const runtimeService =
  swiftText(String.raw`/// Carries the operations of \`serviceCalls\` over a connection that knows services by name:
/// one that signs in on its own and needs no address, as from a phone.
///
///     let client = StitchClient(transport: StitchServiceTransport(open: connection.open))
///
/// The function has only types of Foundation, so that a package which knows nothing of
/// this client can offer it.
public struct StitchServiceTransport: StitchTransport {
    /// Return as soon as the status is known, whatever it is: a refusal of the service is an
    /// answer with its status and body.
    ///
    /// - \`payload\` is the input as JSON.
    /// - \`streams\`: the answer may be faster than its reader, so take from the connection only
    ///   what is read. \`timeout\`, in seconds, is then the time to open it.
    ///
    /// The pieces of \`body\` may end anywhere, inside a line too. Releasing it unread, and
    /// cancelling the task, have to end the call.
    ///
    /// Throw \`URLError(.cannotConnectToHost)\` when nothing was sent,
    /// \`URLError(.timedOut)\` when no answer came in time, and
    /// \`URLError(.networkConnectionLost)\` when the connection ended later, a stream closed at
    /// its longest time included. Any other error reaches the caller as it is.
    public typealias Open = @Sendable (
        _ service: String, _ operation: String, _ payload: Data, _ streams: Bool,
        _ timeout: TimeInterval
    ) async throws -> (status: Int, body: AsyncThrowingStream<Data, any Error>)

    private let open: Open

    public init(open: @escaping Open) { self.open = open }

    public func send(_ request: StitchRequest) async throws -> StitchResponse {
        let parts = request.operation.split(separator: ".", maxSplits: 1)
        guard parts.count == 2, let service = Self.services[String(parts[0])] else {
            throw StitchClientError.invalidRequest(
                "\(request.operation) is not among the service calls of this client")
        }
        do {
            let (status, body) = try await open(
                service, String(parts[1]), request.body ?? StitchClient.noFields, request.streams,
                request.timeout)
            let answer = StitchServiceAnswer(body)
            return StitchResponse(
                status: status, body: StitchPull.stream { try await answer.next() })
        } catch let error as URLError where error.code == .timedOut {
            throw StitchClientError.timedOut(after: request.timeout)
        } catch {
            throw stitchFailure(error, sent: false)
        }
    }
}

/// Says what broke in the words of the client. \`StitchPull\` lets one reader in at a time.
private final class StitchServiceAnswer: @unchecked Sendable {
    private var chunks: AsyncThrowingStream<Data, any Error>.AsyncIterator

    init(_ body: AsyncThrowingStream<Data, any Error>) { chunks = body.makeAsyncIterator() }

    func next() async throws -> Data? {
        do {
            return try await chunks.next()
        } catch {
            throw stitchFailure(error, sent: true)
        }
    }
}
`);
