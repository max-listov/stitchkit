/** Reading a contract stream: NDJSON lines, the protocol envelope, one typed item per pull. */

import { swiftText } from './source';

export const runtimeStream =
  swiftText(String.raw`/// What the contract says about one stream operation.
public struct StitchStreamOperation<Item: Codable & Sendable>: Sendable {
    /// The service and the key of the contract, as in \`jobs.watch\`.
    public let id: String
    public let method: String
    /// Seconds the stream may take to open unless the call says otherwise.
    public let timeout: TimeInterval
    /// Seconds an open stream may send nothing, a heartbeat included.
    public let silence: TimeInterval
    /// Whether opening it twice does what opening it once does.
    public let repeatable: Bool
    let rules: StitchStreamRules

    init(
        _ id: String, _ method: String, timeout: TimeInterval, silence: TimeInterval, repeatable: Bool,
        rules: StitchStreamRules
    ) {
        self.id = id
        self.method = method
        self.timeout = timeout
        self.silence = silence
        self.repeatable = repeatable
        self.rules = rules
    }
}

struct StitchStreamRules: Sendable {
    var maxFrameBytes: Int
    /// Whether items travel inside data, error and end frames.
    var envelope: Bool
    var requiresFinalNewline: Bool
}

private enum StitchFrame<Item: Decodable & Sendable>: Decodable, Sendable {
    case data(Item)
    case error(StitchErrorBody)
    case end

    private enum Keys: String, CodingKey { case type, data, error }

    init(from decoder: any Decoder) throws {
        let frame = try decoder.container(keyedBy: Keys.self)
        switch try frame.decode(String.self, forKey: .type) {
        case "data": self = .data(try frame.decode(Item.self, forKey: .data))
        case "error": self = .error(try frame.decode(StitchErrorBody.self, forKey: .error))
        case "end": self = .end
        default:
            throw DecodingError.dataCorruptedError(
                forKey: .type, in: frame, debugDescription: "unknown stream frame")
        }
    }
}

/// One open stream. Only one reader is let in at a time, so its state needs no lock of its own.
private final class StitchStreamReader<Item: Codable & Sendable>: @unchecked Sendable {
    private let gate = StitchGate()
    private let open: @Sendable () async throws -> StitchResponse
    private let operation: String
    private let rules: StitchStreamRules
    private let silence: TimeInterval
    private let promise: (@Sendable (Item) -> Bool)?
    private let isTerminal: (@Sendable (Item) -> Bool)?
    private let endsAtTerminal: Bool
    private var chunks: AsyncThrowingStream<Data, any Error>.AsyncIterator?
    private var requestId: String?
    private var buffer = Data()
    /// Where the next line starts, and how far past it no line ending was found.
    private var start = 0
    private var searched = 0
    private var sawTerminal = false
    private var done = false

    init(
        _ operation: StitchStreamOperation<Item>, silence: TimeInterval,
        promise: (@Sendable (Item) -> Bool)?, isTerminal: (@Sendable (Item) -> Bool)?,
        endsAtTerminal: Bool, open: @escaping @Sendable () async throws -> StitchResponse
    ) {
        self.operation = operation.id
        rules = operation.rules
        self.silence = silence
        self.promise = promise
        self.isTerminal = isTerminal
        self.endsAtTerminal = endsAtTerminal
        self.open = open
    }

    func next() async throws -> Item? {
        try gate.enter()
        defer { gate.leave() }
        guard !done else { return nil }
        do {
            let item = try await read()
            if item == nil { close() }
            return item
        } catch {
            close()
            try Task.checkCancellation()
            throw error
        }
    }

    private func close() {
        done = true
        chunks = nil
        buffer = Data()
    }

    private func read() async throws -> Item? {
        if chunks == nil {
            let response = try await open()
            requestId = response.headers["x-request-id"]
            chunks = response.body.makeAsyncIterator()
        }
        while let line = try await line() {
            // An empty line is a heartbeat.
            if line.allSatisfy({ $0 == 0x20 || $0 == 0x0D || $0 == 0x09 }) { continue }
            guard rules.envelope else { return try accept(try await decode(Item.self, line)) }
            switch try await decode(StitchFrame<Item>.self, line) {
            case .data(let item):
                return try accept(item)
            case .error(let refusal):
                throw refusal.error(status: nil, requestId: requestId)
            case .end:
                try finish()
                return nil
            }
        }
        try Task.checkCancellation()
        guard !rules.envelope else {
            throw StitchClientError.interrupted("the stream ended without its end frame")
        }
        try finish()
        return nil
    }

    private func accept(_ item: Item) throws -> Item {
        guard promise?(item) ?? true else {
            throw StitchClientError.undecodable(
                operation: operation, path: "", reason: "a value the contract rules out")
        }
        if let isTerminal, isTerminal(item) {
            sawTerminal = true
            if endsAtTerminal { close() }
        }
        return item
    }

    private func finish() throws {
        guard isTerminal == nil || sawTerminal else {
            throw StitchClientError.interrupted("the stream ended before its terminal item")
        }
    }

    /// In a child task, so a large item does not hold the reader's actor.
    private func decode<Value: Decodable & Sendable>(_ type: Value.Type, _ line: Data) async throws -> Value {
        do {
            async let value = JSONDecoder().decode(type, from: line)
            return try await value
        } catch {
            throw StitchClientError.undecodable(
                operation, error, frame: rules.envelope ? "data" : nil)
        }
    }

    private func line() async throws -> Data? {
        while true {
            if let end = buffer[(start + searched)...].firstIndex(of: 0x0A) {
                let line = Data(buffer[start..<end])
                start = end + 1
                searched = 0
                try check(line.count)
                return line
            }
            // Read lines are dropped together, before more bytes come.
            buffer = Data(buffer[start...])
            start = 0
            searched = buffer.count
            try check(searched)
            guard let chunk = try await chunk() else {
                guard !buffer.isEmpty else { return nil }
                guard !rules.requiresFinalNewline else {
                    throw StitchClientError.interrupted("the stream ended inside a line")
                }
                let line = buffer
                buffer = Data()
                searched = 0
                return line
            }
            buffer.append(chunk)
        }
    }

    /// Silence counts only while bytes are awaited, not while the application handles an item.
    private func chunk() async throws -> Data? {
        try await StitchClient.within(
            silence,
            orThrow: .interrupted("the stream was silent for \(silence) s, without a heartbeat")
        ) { try await self.chunks?.next() }
    }

    private func check(_ bytes: Int) throws {
        // An error frame may be larger than the items of a stream of small ones.
        guard bytes <= max(rules.maxFrameBytes, 64 * 1024) else {
            throw StitchClientError.undecodable(
                operation: operation, path: "",
                reason: "a frame is larger than \(rules.maxFrameBytes) bytes")
        }
    }
}

extension StitchClient {
    /// The request goes out when the first item is asked for.
    func stream<Item>(
        _ operation: StitchStreamOperation<Item>, timeout: TimeInterval?, silence: TimeInterval?,
        promise: (@Sendable (Item) -> Bool)? = nil, isTerminal: (@Sendable (Item) -> Bool)? = nil,
        endsAtTerminal: Bool = false, request: @escaping @Sendable () throws -> (String, Data?)
    ) -> AsyncThrowingStream<Item, any Error> {
        let reader = StitchStreamReader<Item>(
            operation, silence: silence ?? operation.silence, promise: promise, isTerminal: isTerminal,
            endsAtTerminal: endsAtTerminal
        ) {
            let (target, body) = try request()
            let limit = timeout ?? operation.timeout
            let outgoing = Self.request(
                operation.id, operation.method, target, body, timeout: min(limit, operation.timeout),
                streams: true)
            return try await Self.within(limit) {
                try await open(outgoing, repeatable: operation.repeatable)
            }
        }
        return AsyncThrowingStream { try await reader.next() }
    }
}
`);
