/** The transport boundary and its default, `URLSession`. */

import { swiftText } from './source';

export const runtimeTransport =
  swiftText(String.raw`public struct StitchRequest: Hashable, Sendable {
    /// The service and the key of the contract, as in \`jobs.start\`: for logs, and for stubs.
    public var operation: String
    public var method: String
    /// The percent-encoded path, with the query when there is one. Starts with a slash.
    public var target: String
    public var headers: [String: String]
    public var body: Data?
    /// The answer is a stream that may be faster than its reader: take from the
    /// connection only what is read.
    public var streams: Bool
    /// Seconds the other side may take to answer, or to open a stream: what the caller waits, and
    /// no more than the contract gives the operation. The client ends the call itself; this is for
    /// a connection that has to pass the limit on.
    public var timeout: TimeInterval

    public init(
        operation: String, method: String, target: String, headers: [String: String] = [:],
        body: Data? = nil, streams: Bool = false, timeout: TimeInterval = 30
    ) {
        self.operation = operation
        self.method = method
        self.target = target
        self.headers = headers
        self.body = body
        self.streams = streams
        self.timeout = timeout
    }

    /// The input this request carries in its body.
    public func input<Input: Decodable>(as type: Input.Type) throws -> Input {
        try JSONDecoder().decode(type, from: body ?? Data())
    }
}

public struct StitchResponse: Sendable {
    public var status: Int
    /// Names in lower case.
    public var headers: [String: String]
    /// The body as it arrives. Releasing it unread has to close the connection.
    public var body: AsyncThrowingStream<Data, any Error>

    public init(
        status: Int, headers: [String: String] = [:], body: AsyncThrowingStream<Data, any Error>
    ) {
        self.status = status
        self.headers = headers
        self.body = body
    }

    public init(status: Int, headers: [String: String] = [:], body: Data) {
        self.init(status: status, headers: headers, body: AsyncThrowingStream { continuation in
            continuation.yield(body)
            continuation.finish()
        })
    }
}

/// Carries requests to the server. The client owns timeouts, status codes and decoding.
public protocol StitchTransport: Sendable {
    /// Return as soon as the status and headers are known, whatever the status is.
    ///
    /// Throw \`StitchClientError.unreachable\` when no connection was made and
    /// \`.interrupted\` when it broke later; any other error reaches the caller
    /// as it is. A cancelled task has to end the exchange: that is also how a
    /// timeout stops it.
    func send(_ request: StitchRequest) async throws -> StitchResponse
}

/// HTTP over \`URLSession\`.
public struct StitchURLSessionTransport: StitchTransport {
    public let baseURL: URL
    public let session: URLSession
    public let authorize: @Sendable (URLRequest) async throws -> URLRequest

    /// \`authorize\` sees every request last: add credentials there.
    public init(
        baseURL: URL,
        session: URLSession = .shared,
        authorize: @escaping @Sendable (URLRequest) async throws -> URLRequest = { $0 }
    ) {
        self.baseURL = baseURL
        self.session = session
        self.authorize = authorize
    }

    public func send(_ request: StitchRequest) async throws -> StitchResponse {
        var outgoing = URLRequest(url: try url(request.target))
        outgoing.httpMethod = request.method
        outgoing.httpBody = request.body
        // The client's own deadline ends the exchange; an open stream may be quiet for long.
        outgoing.timeoutInterval = 7 * 24 * 3600
        for (name, value) in request.headers { outgoing.setValue(value, forHTTPHeaderField: name) }
        let authorized = try await authorize(outgoing)
        #if !canImport(FoundationNetworking)
        if request.streams { return try await StitchURLStream.open(authorized, on: session) }
        #endif
        let exchange = StitchURLExchange()
        #if canImport(FoundationNetworking)
        // This Foundation gives a task no delegate of its own.
        let own = URLSession(configuration: session.configuration, delegate: exchange, delegateQueue: nil)
        defer { own.finishTasksAndInvalidate() }
        let task = own.dataTask(with: authorized)
        #else
        let task = session.dataTask(with: authorized)
        task.delegate = exchange
        #endif
        return try await exchange.open(task)
    }

    func url(_ target: String, socket: Bool = false) throws -> URL {
        guard var parts = URLComponents(url: baseURL, resolvingAgainstBaseURL: false),
              parts.host != nil, parts.user == nil, parts.password == nil, parts.query == nil,
              parts.fragment == nil, parts.scheme == "https" || parts.scheme == "http"
        else { throw StitchClientError.invalidRequest("unusable base URL") }
        if socket { parts.scheme = parts.scheme == "https" ? "wss" : "ws" }
        if parts.percentEncodedPath.hasSuffix("/") { parts.percentEncodedPath.removeLast() }
        let pieces = target.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
        parts.percentEncodedPath += pieces[0]
        if pieces.count > 1 { parts.percentEncodedQuery = String(pieces[1]) }
        guard let url = parts.url else { throw StitchClientError.invalidRequest("unusable URL") }
        return url
    }
}

/// A stream of bytes read on demand. It has one reader: a second one gets an error, not a race.
final class StitchPull: @unchecked Sendable {
    private let gate = StitchGate()
    private let source: @Sendable () async throws -> Data?
    private let close: @Sendable () -> Void

    static func stream(
        close: @escaping @Sendable () -> Void = {}, _ source: @escaping @Sendable () async throws -> Data?
    ) -> AsyncThrowingStream<Data, any Error> {
        let pull = StitchPull(source, close)
        return AsyncThrowingStream { try await pull.next() }
    }

    private init(
        _ source: @escaping @Sendable () async throws -> Data?, _ close: @escaping @Sendable () -> Void
    ) {
        self.source = source
        self.close = close
    }

    // The stream holds the only reference, so leaving it ends the exchange.
    deinit { close() }

    private func next() async throws -> Data? {
        try gate.enter()
        defer { gate.leave() }
        return try await source()
    }
}

/// Lets one reader in at a time.
final class StitchGate: @unchecked Sendable {
    private let lock = NSLock()
    private var reading = false

    func enter() throws {
        try lock.withLock {
            guard !reading else { throw StitchClientError.invalidRequest("a stream has one reader") }
            reading = true
        }
    }

    func leave() { lock.withLock { reading = false } }
}

#if !canImport(FoundationNetworking)
/// A stream read from the connection only as fast as the application takes it.
///
/// \`URLSessionTask.suspend()\` does not do that: on macOS 15 a suspended task goes
/// on delivering. The bytes of the session itself hold the connection back.
private final class StitchURLStream: @unchecked Sendable {
    /// A line is handed on when it ends; of a longer one, this many bytes at a time.
    private static let most = 16 * 1024

    private let task: URLSessionDataTask
    private var bytes: URLSession.AsyncBytes.AsyncIterator

    static func open(_ request: URLRequest, on session: URLSession) async throws -> StitchResponse {
        let route = StitchURLRoute()
        do {
            let (bytes, response) = try await session.bytes(for: request, delegate: route)
            guard let http = response as? HTTPURLResponse else {
                bytes.task.cancel()
                throw StitchClientError.interrupted("not an HTTP response")
            }
            let stream = StitchURLStream(bytes)
            return StitchResponse(
                status: http.statusCode, headers: stitchHeaders(http),
                body: StitchPull.stream(close: { bytes.task.cancel() }) { try await stream.next() })
        } catch {
            throw stitchFailure(error, sent: route.reached)
        }
    }

    private init(_ bytes: URLSession.AsyncBytes) {
        task = bytes.task
        self.bytes = bytes.makeAsyncIterator()
    }

    /// \`StitchPull\` lets one reader in at a time.
    private func next() async throws -> Data? {
        try await withTaskCancellationHandler {
            // A local copy: the loop runs once per byte.
            var bytes = self.bytes
            defer { self.bytes = bytes }
            var chunk: [UInt8] = []
            do {
                while let byte = try await bytes.next() {
                    chunk.append(byte)
                    if byte == 0x0A || chunk.count == Self.most { break }
                }
            } catch {
                throw stitchFailure(error, sent: true)
            }
            return chunk.isEmpty ? nil : Data(chunk)
        } onCancel: {
            task.cancel()
        }
    }
}

/// Remembers that a server answered with a redirect, so a later failure is not "never reached".
private final class StitchURLRoute: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var redirected = false

    var reached: Bool { lock.withLock { redirected } }

    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        lock.withLock { redirected = true }
        completionHandler(request)
    }
}
#endif

/// Names in lower case.
private func stitchHeaders(_ response: HTTPURLResponse) -> [String: String] {
    var headers: [String: String] = [:]
    for (name, value) in response.allHeaderFields { headers["\(name)".lowercased()] = "\(value)" }
    return headers
}

/// \`sent\`: whether a part of the call has reached a server.
func stitchFailure(_ error: any Error, sent: Bool) -> any Error {
    guard let failure = error as? URLError else { return error }
    switch failure.code {
    case .cancelled:
        return CancellationError()
    case .cannotFindHost, .cannotConnectToHost, .dnsLookupFailed, .notConnectedToInternet,
        .secureConnectionFailed, .serverCertificateUntrusted, .serverCertificateHasBadDate,
        .serverCertificateNotYetValid, .serverCertificateHasUnknownRoot,
        .appTransportSecurityRequiresSecureConnection:
        return sent
            ? StitchClientError.interrupted(failure.localizedDescription)
            : StitchClientError.unreachable(failure.localizedDescription)
    default:
        return StitchClientError.interrupted(failure.localizedDescription)
    }
}

/// One \`URLSession\` exchange: the head once, then the body as it arrives.
private final class StitchURLExchange: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    #if canImport(FoundationNetworking)
    /// This Foundation cannot pause a transfer, so a reader this far behind ends it.
    private static let limit = 64 * 1024 * 1024
    #endif

    private let lock = NSLock()
    private var task: URLSessionDataTask?
    private var head: CheckedContinuation<(Int, [String: String]), any Error>?
    private var reader: CheckedContinuation<Data?, any Error>?
    private var unread: [Data] = []
    private var unreadBytes = 0
    /// Whether a part of the call has reached a server.
    private var sent = false
    private var end: Result<Void, any Error>?

    func open(_ task: URLSessionDataTask) async throws -> StitchResponse {
        let (status, headers) = try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                let ended: Bool = lock.withLock {
                    guard end == nil else { return true }
                    self.task = task
                    head = continuation
                    return false
                }
                if ended { return continuation.resume(throwing: CancellationError()) }
                task.resume()
            }
        } onCancel: {
            task.cancel()
        }
        return StitchResponse(
            status: status, headers: headers,
            body: StitchPull.stream(close: { task.cancel() }) { try await self.next() })
    }

    private func next() async throws -> Data? {
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                let ready: Result<Data?, any Error>? = lock.withLock {
                    guard !unread.isEmpty else {
                        if let end { return end.map { nil } }
                        reader = continuation
                        return nil
                    }
                    let chunk = unread.removeFirst()
                    unreadBytes -= chunk.count
                    return .success(chunk)
                }
                if let ready { continuation.resume(with: ready) }
            }
        } onCancel: {
            lock.withLock { task }?.cancel()
        }
    }

    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        lock.withLock { sent = true }
        completionHandler(request)
    }

    func urlSession(
        _ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
        completionHandler: @escaping @Sendable (URLSession.ResponseDisposition) -> Void
    ) {
        let waiting = lock.withLock {
            sent = true
            defer { head = nil }
            return head
        }
        guard let http = response as? HTTPURLResponse else {
            waiting?.resume(throwing: StitchClientError.interrupted("not an HTTP response"))
            return completionHandler(.cancel)
        }
        waiting?.resume(returning: (http.statusCode, stitchHeaders(http)))
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        let waiting: CheckedContinuation<Data?, any Error>? = lock.withLock {
            // What arrives after the end was decided is nobody's.
            guard end == nil else { return nil }
            if let reader {
                self.reader = nil
                return reader
            }
            unread.append(data)
            unreadBytes += data.count
            #if canImport(FoundationNetworking)
            if unreadBytes > Self.limit {
                end = .failure(StitchClientError.interrupted("the reader is too far behind"))
                dataTask.cancel()
            }
            #endif
            return nil
        }
        waiting?.resume(returning: data)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
        let (head, reader, result) = lock.withLock {
            let result = end ?? error.map { .failure(stitchFailure($0, sent: sent)) } ?? .success(())
            end = result
            defer {
                self.head = nil
                self.reader = nil
                self.task = nil
            }
            return (self.head, self.reader, result)
        }
        if let head {
            head.resume(with: result.flatMap {
                .failure(StitchClientError.interrupted("the exchange ended without a response"))
            })
        }
        reader?.resume(with: result.map { nil })
    }
}
`);
