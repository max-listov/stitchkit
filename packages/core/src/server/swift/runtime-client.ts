/** The client itself: operations, deadlines, repeats and refusals, over whichever transport it was given. */

import { swiftText } from './source';

export const runtimeClient =
  swiftText(String.raw`/// What the contract says about one operation. Methods of the client call through it,
/// and a \`StitchStubTransport\` answers by it.
public struct StitchOperation<Output: Codable & Sendable>: Sendable {
    /// The service and the key of the contract, as in \`jobs.start\`.
    public let id: String
    public let method: String
    /// Seconds a call waits unless it says otherwise.
    public let timeout: TimeInterval
    /// Whether sending it twice does what sending it once does.
    public let repeatable: Bool

    init(_ id: String, _ method: String, timeout: TimeInterval, repeatable: Bool) {
        self.id = id
        self.method = method
        self.timeout = timeout
        self.repeatable = repeatable
    }
}

/// The output of an operation that answers with none.
public struct StitchNothing: Codable, Hashable, Sendable {
    public init() {}
}

/// Safe to share between tasks.
public struct StitchClient: Sendable {
    let transport: any StitchTransport
    let retries: Int

    /// \`retries\` is how many more times a repeatable operation is sent when the network
    /// failed before any answer. Everything stays within the timeout of the call.
    public init(transport: any StitchTransport, retries: Int = 2) {
        self.transport = transport
        self.retries = retries
    }

    /// Talk HTTP to \`baseURL\` through \`URLSession\`.
    public init(
        baseURL: URL,
        session: URLSession = .shared,
        retries: Int = 2,
        authorize: @escaping @Sendable (URLRequest) async throws -> URLRequest = { $0 }
    ) {
        self.init(
            transport: StitchURLSessionTransport(
                baseURL: baseURL, session: session, authorize: authorize),
            retries: retries)
    }
}

extension StitchClient {
    /// The body of an input without fields.
    static let noFields = Data("{}".utf8)

    static func escape(_ value: String) throws -> String {
        let safe = CharacterSet(
            charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
        guard let encoded = value.addingPercentEncoding(withAllowedCharacters: safe) else {
            throw StitchClientError.invalidRequest("text that is not Unicode")
        }
        return encoded
    }

    static func segment(_ value: String) throws -> String {
        guard !value.isEmpty, value != ".", value != ".." else {
            throw StitchClientError.invalidRequest("a path parameter is empty or a dot segment")
        }
        return try escape(value)
    }

    static func json(_ value: some Encodable) throws -> Data {
        do {
            return try JSONEncoder().encode(value)
        } catch {
            throw StitchClientError.invalidRequest("the input is not JSON: \(error)")
        }
    }

    static func request(
        _ id: String, _ method: String, _ target: String, _ body: Data?, timeout: TimeInterval,
        streams: Bool = false
    ) -> StitchRequest {
        var headers = ["Accept": "application/json"]
        if body != nil { headers["Content-Type"] = "application/json" }
        return StitchRequest(
            operation: id, method: method, target: target, headers: headers, body: body,
            streams: streams, timeout: timeout)
    }

    /// \`promise\` is what the contract guarantees about an output that is itself a literal.
    func call<Output>(
        _ operation: StitchOperation<Output>, _ target: String, body: Data? = nil,
        timeout: TimeInterval?, promise: (@Sendable (Output) -> Bool)? = nil
    ) async throws -> Output {
        let limit = timeout ?? operation.timeout
        let request = Self.request(
            operation.id, operation.method, target, body, timeout: min(limit, operation.timeout))
        return try await Self.within(limit) {
            let response = try await open(request, repeatable: operation.repeatable)
            let data = try await Self.collect(response.body)
            // Decoded here, in the child task: a large answer does not hold the caller's actor.
            return try Self.decode(operation.id, data, promise)
        }
    }

    func call(
        _ operation: StitchOperation<StitchNothing>, _ target: String, body: Data? = nil,
        timeout: TimeInterval?
    ) async throws {
        let limit = timeout ?? operation.timeout
        let request = Self.request(
            operation.id, operation.method, target, body, timeout: min(limit, operation.timeout))
        try await Self.within(limit) {
            let response = try await open(request, repeatable: operation.repeatable)
            _ = try await Self.collect(response.body)
        }
    }

    static func decode<Value: Decodable>(
        _ operation: String, _ data: Data, _ promise: ((Value) -> Bool)?
    ) throws -> Value {
        let value: Value
        do {
            value = try JSONDecoder().decode(Value.self, from: data)
        } catch {
            throw StitchClientError.undecodable(operation, error)
        }
        guard promise?(value) ?? true else {
            throw StitchClientError.undecodable(
                operation: operation, path: "", reason: "a value the contract rules out")
        }
        return value
    }

    /// Send, and turn a refusal into an error.
    func open(_ request: StitchRequest, repeatable: Bool) async throws -> StitchResponse {
        let response = try await send(request, repeatable: repeatable)
        if (200..<300).contains(response.status) { return response }
        // A refusal whose body is lost or foreign is still that refusal.
        let data = (try? await Self.collect(response.body)) ?? Data()
        try Task.checkCancellation()
        guard let refusal = try? JSONDecoder().decode(StitchErrorEnvelope.self, from: data) else {
            throw StitchClientError.http(status: response.status)
        }
        // Both sides count the same time. Which of them notices first is not for the caller to tell apart.
        if response.status == 408, refusal.error.code == "REQUEST_TIMEOUT" {
            throw StitchClientError.timedOut(after: request.timeout)
        }
        throw refusal.error.error(
            status: response.status, requestId: response.headers["x-request-id"])
    }

    /// Any answer ends the attempts; only a transport that brought none is asked again.
    private func send(_ request: StitchRequest, repeatable: Bool) async throws -> StitchResponse {
        var attempt = 0
        while true {
            do {
                return try await transport.send(request)
            } catch let error as StitchClientError {
                switch error {
                case .unreachable, .interrupted:
                    guard repeatable, attempt < retries else { throw error }
                default:
                    throw error
                }
            }
            attempt += 1
            let pause = min(0.1 * Double(1 << min(attempt - 1, 10)), 2) * Double.random(in: 0.8...1.2)
            try await Task.sleep(nanoseconds: UInt64(pause * 1e9))
        }
    }

    private static func collect(_ body: AsyncThrowingStream<Data, any Error>) async throws -> Data {
        var data = Data()
        for try await chunk in body { data.append(chunk) }
        // A cancelled stream ends as a finished one does.
        try Task.checkCancellation()
        return data
    }

    /// Run the work, and cancel it when the time is up.
    static func within<Value: Sendable>(
        _ seconds: TimeInterval, orThrow late: StitchClientError? = nil,
        _ work: @escaping @Sendable () async throws -> Value
    ) async throws -> Value {
        guard seconds > 0 else { throw StitchClientError.invalidRequest("timeout is not positive") }
        do {
            return try await withThrowingTaskGroup(of: Value.self) { group in
                defer { group.cancelAll() }
                group.addTask { try await work() }
                if seconds < 1e9 {
                    group.addTask {
                        try await Task.sleep(nanoseconds: UInt64(seconds * 1e9))
                        throw late ?? StitchClientError.timedOut(after: seconds)
                    }
                }
                guard let first = try await group.next() else { throw CancellationError() }
                return first
            }
        } catch {
            try Task.checkCancellation()
            throw error
        }
    }
}
`);
