/** HTTP/1.1 over a Unix socket, for a server on the same machine that opens no port. */

import { swiftText } from './source';

export const runtimeUnixSocket =
  swiftText(String.raw`/// HTTP over the Unix socket at \`path\`, one connection per call.
public struct StitchUnixSocketTransport: StitchTransport {
    public let path: String
    /// Sent with every request.
    public let headers: [String: String]

    public init(path: String, headers: [String: String] = [:]) {
        self.path = path
        self.headers = headers
    }

    public func send(_ request: StitchRequest) async throws -> StitchResponse {
        let head = try self.head(of: request)
        let connection = try StitchUnixConnection(path: path)
        try await connection.write(head + (request.body ?? Data()))
        let (status, headers) = try await connection.readHead(for: request.method)
        return StitchResponse(
            status: status, headers: headers,
            body: StitchPull.stream { try await connection.readBody() })
    }

    private func head(of request: StitchRequest) throws -> Data {
        var fields = headers.merging(request.headers) { _, own in own }
        fields["Host"] = fields["Host"] ?? "localhost"
        fields["Connection"] = "close"
        if let body = request.body { fields["Content-Length"] = String(body.count) }
        var lines = ["\(request.method) \(request.target) HTTP/1.1"]
        for (name, value) in fields.sorted(by: { $0.key < $1.key }) { lines.append("\(name): \(value)") }
        for line in lines where line.utf8.contains(where: { $0 < 0x20 && $0 != 0x09 }) {
            throw StitchClientError.invalidRequest("a control character in the request head")
        }
        return Data((lines.joined(separator: "\r\n") + "\r\n\r\n").utf8)
    }
}

/// The system call, named apart from the method that prepares it.
private func stitchConnect(
    _ descriptor: Int32, _ address: UnsafePointer<sockaddr>, _ length: socklen_t
) -> Int32 {
    connect(descriptor, address, length)
}

/// Dispatch sources of one descriptor that wake one waiter. Everything happens on their queue.
private final class StitchSources: @unchecked Sendable {
    private let sources: [any DispatchSourceProtocol]
    private let done: () -> Void
    private var left: Int

    init(_ sources: [any DispatchSourceProtocol], _ done: @escaping () -> Void) {
        self.sources = sources
        self.done = done
        left = sources.count
    }

    func start() {
        for source in sources {
            source.setEventHandler { for each in self.sources { each.cancel() } }
            // The descriptor may be closed only after every source has let it go.
            source.setCancelHandler {
                self.left -= 1
                if self.left == 0 { self.done() }
            }
            source.resume()
        }
    }
}

/// One request and its response. The calls come one after another; only the
/// descriptor is touched from outside, to end a wait when the task is cancelled.
private final class StitchUnixConnection: @unchecked Sendable {
    private enum Framing {
        case length(Int)
        case chunked
        /// Inside a chunk: the bytes of it that are still to come.
        case chunk(Int)
        case untilClose
        case done
    }

    private static let queue = DispatchQueue(label: "stitchkit.unix-socket")
    private static let maxHeadBytes = 64 * 1024

    private let descriptor: Int32
    private var buffer = Data()
    private var framing = Framing.done

    init(path: String) throws {
        #if canImport(Darwin)
        descriptor = socket(AF_UNIX, SOCK_STREAM, 0)
        #else
        descriptor = socket(AF_UNIX, Int32(SOCK_STREAM.rawValue), 0)
        #endif
        guard descriptor >= 0 else { throw StitchClientError.unreachable(Self.reason(errno)) }
        // From here a failure runs deinit, which closes the descriptor.
        try connect(to: path)
    }

    deinit {
        close(descriptor)
    }

    private func connect(to path: String) throws {
        _ = fcntl(descriptor, F_SETFD, FD_CLOEXEC)
        _ = fcntl(descriptor, F_SETFL, O_NONBLOCK)
        #if canImport(Darwin)
        var on: Int32 = 1
        setsockopt(descriptor, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
        #endif
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        let bytes = Array(path.utf8)
        let fits = withUnsafeMutableBytes(of: &address.sun_path) { field in
            guard !bytes.isEmpty, bytes.count < field.count, !bytes.contains(0) else { return false }
            field.copyBytes(from: bytes)
            return true
        }
        guard fits else {
            throw StitchClientError.invalidRequest("the socket path is empty or too long: \(path)")
        }
        // A local connect is settled at once; a full backlog is refused rather than waited for.
        let status = withUnsafePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { generic in
                stitchConnect(descriptor, generic, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        guard status == 0 else {
            throw StitchClientError.unreachable("\(path): \(Self.reason(errno))")
        }
    }

    private static func reason(_ code: Int32) -> String { String(cString: strerror(code)) }

    // MARK: Bytes

    private enum Readiness { case reading, either }

    /// Suspend until the descriptor can be read, or read or written, or the task is cancelled.
    private func wait(for readiness: Readiness) async throws {
        try Task.checkCancellation()
        await withTaskCancellationHandler {
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                Self.queue.async { [self] in
                    var sources: [any DispatchSourceProtocol] = [
                        DispatchSource.makeReadSource(fileDescriptor: descriptor, queue: Self.queue)
                    ]
                    if readiness == .either {
                        sources.append(
                            DispatchSource.makeWriteSource(fileDescriptor: descriptor, queue: Self.queue))
                    }
                    let waiting = StitchSources(sources) { continuation.resume() }
                    waiting.start()
                }
            }
        } onCancel: {
            // Both directions become ready, which wakes the sources.
            shutdown(descriptor, Int32(SHUT_RDWR))
        }
        try Task.checkCancellation()
    }

    /// Bytes of an answer that came before the request was read whole. Past this
    /// many the server is not going to read it, and the answer is what counts.
    private static let maxEarlyBytes = 1024 * 1024

    func write(_ data: Data) async throws {
        #if canImport(Darwin)
        let flags: Int32 = 0
        #else
        let flags = Int32(MSG_NOSIGNAL)
        #endif
        var sent = 0
        while sent < data.count {
            let count = data.withUnsafeBytes { bytes in
                send(descriptor, bytes.baseAddress! + sent, bytes.count - sent, flags)
            }
            if count > 0 {
                sent += count
            } else if errno == EAGAIN || errno == EWOULDBLOCK {
                // A server that answers before it reads stops reading once its answer is not taken.
                switch receive() {
                case .bytes: if buffer.count > Self.maxEarlyBytes { return }
                case .nothingYet: try await wait(for: .either)
                case .end, .failed: return
                }
            } else if errno != EINTR {
                // The server may have answered and gone: let the answer speak.
                return
            }
        }
    }

    private enum Received { case bytes, nothingYet, end, failed(String) }

    /// What the descriptor has now, into the buffer.
    private func receive() -> Received {
        while true {
            var chunk = [UInt8](repeating: 0, count: 64 * 1024)
            let count = read(descriptor, &chunk, chunk.count)
            if count > 0 {
                buffer.append(contentsOf: chunk[..<count])
                return .bytes
            }
            if count == 0 { return .end }
            switch errno {
            case EAGAIN, EWOULDBLOCK: return .nothingYet
            case EINTR: continue
            default: return .failed(Self.reason(errno))
            }
        }
    }

    /// More bytes into the buffer; false at the end of the connection.
    private func fill() async throws -> Bool {
        while true {
            switch receive() {
            case .bytes: return true
            case .end: return false
            case .nothingYet: try await wait(for: .reading)
            case .failed(let reason): throw StitchClientError.interrupted(reason)
            }
        }
    }

    private func take(_ count: Int) -> Data {
        let bytes = Data(buffer.prefix(count))
        buffer.removeFirst(bytes.count)
        // Removing only moves the start: the bytes in front of it stay in memory, and a
        // connection may live for days. What is left moves once they outnumber it.
        if buffer.startIndex > buffer.count { buffer = Data(buffer) }
        return bytes
    }

    /// One line without its ending.
    private func line() async throws -> String {
        while true {
            if let end = buffer.firstIndex(of: 0x0A) {
                var line = take(end - buffer.startIndex + 1).dropLast()
                if line.last == 0x0D { line = line.dropLast() }
                return String(decoding: line, as: UTF8.self)
            }
            guard buffer.count <= Self.maxHeadBytes else {
                throw StitchClientError.interrupted("the response head is too long")
            }
            guard try await fill() else {
                try Task.checkCancellation()
                throw StitchClientError.interrupted("the server closed the connection")
            }
        }
    }

    // MARK: HTTP

    func readHead(for method: String) async throws -> (Int, [String: String]) {
        while true {
            let start = try await line().split(separator: " ", maxSplits: 2)
            guard start.count >= 2, start[0].hasPrefix("HTTP/1."), let status = Int(start[1]) else {
                throw StitchClientError.interrupted("not an HTTP response")
            }
            var headers: [String: String] = [:]
            var bytes = 0
            while case let line = try await line(), !line.isEmpty {
                bytes += line.utf8.count
                guard bytes <= Self.maxHeadBytes else {
                    throw StitchClientError.interrupted("the response head is too long")
                }
                guard let colon = line.firstIndex(of: ":") else {
                    throw StitchClientError.interrupted("a malformed response header")
                }
                let name = line[..<colon].lowercased()
                let value = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
                headers[name] = headers[name].map { "\($0), \(value)" } ?? value
            }
            // 1xx announces the real response.
            if (100..<200).contains(status) { continue }
            framing = try Self.framing(status, headers, method)
            return (status, headers)
        }
    }

    private static func framing(
        _ status: Int, _ headers: [String: String], _ method: String
    ) throws -> Framing {
        if status == 204 || status == 304 || method == "HEAD" { return .done }
        if let coding = headers["transfer-encoding"] {
            guard coding.lowercased() == "chunked" else {
                throw StitchClientError.interrupted("unsupported transfer encoding \(coding)")
            }
            return .chunked
        }
        guard let length = headers["content-length"] else { return .untilClose }
        guard let count = Int(length), count >= 0 else {
            throw StitchClientError.interrupted("a malformed content length")
        }
        return .length(count)
    }

    /// The next bytes of the body; nil when it is complete.
    func readBody() async throws -> Data? {
        while true {
            switch framing {
            case .done:
                return nil
            case .length(0):
                framing = .done
            case .length(let left):
                let bytes = try await some(left)
                framing = .length(left - bytes.count)
                return bytes
            case .chunked:
                let size = try await line().prefix { $0 != ";" }.trimmingCharacters(in: .whitespaces)
                guard let count = Int(size, radix: 16), count >= 0 else {
                    throw StitchClientError.interrupted("a malformed chunk")
                }
                if count == 0 {
                    while try await !line().isEmpty {}
                    framing = .done
                } else {
                    framing = .chunk(count)
                }
            case .chunk(0):
                guard try await line().isEmpty else {
                    throw StitchClientError.interrupted("a malformed chunk")
                }
                framing = .chunked
            case .chunk(let left):
                let bytes = try await some(left)
                framing = .chunk(left - bytes.count)
                return bytes
            case .untilClose:
                if !buffer.isEmpty { return take(buffer.count) }
                if try await !fill() { framing = .done }
            }
        }
    }

    private func some(_ limit: Int) async throws -> Data {
        if buffer.isEmpty {
            guard try await fill() else {
                try Task.checkCancellation()
                throw StitchClientError.interrupted("the server closed the connection")
            }
        }
        return take(limit)
    }
}
`);
