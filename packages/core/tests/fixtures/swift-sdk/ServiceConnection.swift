import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// Stands for a connection that knows services by name, and hands an answer over in pieces of its own.
struct ServiceConnection: Sendable {
    let path: String

    private struct Call: Encodable { let service, operation, payload: String }

    func open(
        service: String, operation: String, payload: Data, streams: Bool, timeout: TimeInterval
    ) async throws -> (status: Int, body: AsyncThrowingStream<Data, any Error>) {
        guard timeout <= 30 else { throw URLError(.badURL) }
        let call = Call(
            service: service, operation: operation, payload: String(decoding: payload, as: UTF8.self))
        do {
            let answer = try await StitchUnixSocketTransport(path: path).send(.init(
                operation: operation, method: "POST", target: "/call", body: JSONEncoder().encode(call),
                streams: streams))
            let pieces = Pieces(answer.body)
            return (answer.status, StitchPull.stream { try await pieces.next() })
        } catch StitchClientError.unreachable {
            throw URLError(.cannotConnectToHost)
        }
    }

    private final class Pieces: @unchecked Sendable {
        private var chunks: AsyncThrowingStream<Data, any Error>.AsyncIterator
        private var rest = Data()

        init(_ body: AsyncThrowingStream<Data, any Error>) { chunks = body.makeAsyncIterator() }

        func next() async throws -> Data? {
            do {
                if rest.isEmpty { rest = try await chunks.next() ?? Data() }
            } catch is StitchClientError {
                throw URLError(.networkConnectionLost)
            }
            guard !rest.isEmpty else { return nil }
            let piece = Data(rest.prefix(7_001))
            rest = Data(rest.dropFirst(7_001))
            return piece
        }
    }
}
