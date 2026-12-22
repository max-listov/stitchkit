/** One-way snapshots: complete states over an authorized WebSocket. */

export const runtimeSnapshots = `/// How a snapshot socket ended. A missing value is one Foundation did not supply.
public struct StitchSnapshotEnded: Error, Hashable, Sendable {
    public let httpStatus: Int?
    public let closeCode: Int?
}

/// Watches complete states over WebSocket. The application owns reconnection.
public struct StitchSnapshotClient: Sendable {
    let transport: StitchURLSessionTransport

    public init(transport: StitchURLSessionTransport) {
        self.transport = transport
    }

    func request(_ path: String) async throws -> URLRequest {
        let url = try transport.url(path, socket: true)
        let request = try await transport.authorize(URLRequest(url: url))
        guard request.url == url else {
            throw StitchClientError.invalidRequest("authorize changed the address")
        }
        return request
    }

    func watch<Value: Decodable & Sendable>(
        _ name: String, _ request: URLRequest, maxBytes: Int,
        next: @Sendable (Value) async throws -> Void
    ) async throws {
        try Task.checkCancellation()
        let socket = transport.session.webSocketTask(with: request)
        socket.maximumMessageSize = maxBytes
        defer { socket.cancel(with: .goingAway, reason: nil) }
        try await withTaskCancellationHandler(operation: {
            try Task.checkCancellation()
            socket.resume()
            while true {
                try Task.checkCancellation()
                let frame: URLSessionWebSocketTask.Message
                do {
                    frame = try await socket.receive()
                } catch {
                    // Capture the peer's outcome before local cleanup changes the task.
                    let status = (socket.response as? HTTPURLResponse)?.statusCode
                    let code = socket.closeCode
                    try Task.checkCancellation()
                    throw StitchSnapshotEnded(
                        httpStatus: status, closeCode: code == .invalid ? nil : code.rawValue)
                }
                try Task.checkCancellation()
                guard case .string(let text) = frame, text.utf8.count <= maxBytes else {
                    throw StitchClientError.undecodable(
                        operation: name, path: "", reason: "expected a text frame within the limit")
                }
                let value: Value
                do {
                    value = try JSONDecoder().decode(Value.self, from: Data(text.utf8))
                } catch {
                    throw StitchClientError.undecodable(name, error)
                }
                try await next(value)
            }
        }, onCancel: { socket.cancel(with: .goingAway, reason: nil) })
    }
}
`;
