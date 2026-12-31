import Foundation

/// What a generated client does over any connection. Give it three clients of one contract: over the
/// connection under test, over one with nobody behind it, and over one that ends after the call was sent.
struct Relay {
    let client: StitchClient
    let absent: StitchClient
    let broken: StitchClient
    /// Whether this connection can hold the server back while its reader is slow.
    var pauses = true

    private var relay: API.RelayService { client.relay }

    func run() async throws {
        try await answers()
        try await refusals()
        try await limits()
        try await streams()
        try await feeds()
    }

    private func check(_ condition: Bool, _ what: String, line: Int = #line) {
        guard condition else { fatalError("Relay.swift:\(line): \(what)") }
    }

    private func failure(line: Int = #line, _ work: () async throws -> Void) async -> StitchClientError {
        do {
            try await work()
        } catch let error as StitchClientError {
            return error
        } catch {
            fatalError("Relay.swift:\(line): unexpected \(error)")
        }
        fatalError("Relay.swift:\(line): expected a failure")
    }

    /// Until the server has let go of what was given up.
    private func idle(_ what: String) async throws {
        for _ in 0..<150 {
            let open = try await relay.open()
            if open.calls == 0, open.streams == 0 { return }
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        fatalError("\(what): the server still works on it")
    }

    private func answers() async throws {
        for length in [0, 10, 100_000] {
            let answer = try await relay.text(input: .init(length: Int64(length)))
            check(answer.text == String(repeating: "é", count: length), "a text of \(length)")
        }
        try await withThrowingTaskGroup(of: Int.self) { group in
            for length in 1...6 {
                group.addTask { try await relay.text(input: .init(length: Int64(length))).text.count }
            }
            let counts = try await group.reduce(into: Set<Int>()) { $0.insert($1) }
            check(counts == Set(1...6), "calls at once")
        }
    }

    private func refusals() async throws {
        guard case .server(let busy) = await failure({ _ = try await relay.fail(input: .init(how: .busy)) })
        else { fatalError("busy") }
        check(busy.status == 409 && busy.code == .relayBusy && busy.retryable == true, "\(busy)")
        check(busy.message == "The relay is busy" && busy.details?["run"] == .integer(7), "\(busy)")
        guard case .unreachable = await failure({ _ = try await absent.relay.fail(input: .init(how: .busy)) })
        else { fatalError("nobody there") }
        guard case .interrupted = await failure({ _ = try await broken.relay.fail(input: .init(how: .slow)) })
        else { fatalError("a connection that ended") }
    }

    private func limits() async throws {
        let started = Date()
        guard case .timedOut(0.3) = await failure({
            _ = try await relay.fail(input: .init(how: .slow), timeout: 0.3)
        }) else { fatalError("the caller's timeout") }
        guard case .timedOut(1.5) = await failure({ _ = try await relay.fail(input: .init(how: .slow)) })
        else { fatalError("the contract's timeout") }
        // The caller would wait longer, so it is the server that ends this one.
        guard case .timedOut(1.5) = await failure({
            _ = try await relay.fail(input: .init(how: .slow), timeout: 20)
        }) else { fatalError("the server's timeout") }
        check(Date().timeIntervalSince(started) < 8, "a timeout ends the call")
        try await idle("a call out of time")

        let slow = Task { try await relay.fail(input: .init(how: .slow)) }
        try await Task.sleep(nanoseconds: 200_000_000)
        check(try await relay.open().calls == 1, "the call is on the server")
        slow.cancel()
        guard case .failure(let error) = await slow.result, error is CancellationError
        else { fatalError("cancellation") }
        try await idle("a cancelled call")
    }

    private func streams() async throws {
        var seen: [API.RelayWatchItem] = []
        for try await event in relay.watch(input: .init(how: .end)) { seen.append(event) }
        guard seen.count == 2, case .line(let line) = seen[0], line.text == "one", case .done = seen[1]
        else { fatalError("\(seen)") }
        guard case .server(let later) = await failure({
            for try await _ in relay.watch(input: .init(how: .error)) {}
        }) else { fatalError("an error in an open stream") }
        check(later.code == "BUSY" && later.retryable == true, "\(later)")
        guard case .server(let refused) = await failure({
            for try await _ in relay.watch(input: .init(how: .refused)) {}
        }) else { fatalError("a refused stream") }
        check(refused.code == .forbidden && refused.message == "No", "\(refused)")
        guard case .interrupted = await failure({
            for try await _ in broken.relay.watch(input: .init(how: .forever)) {}
        }) else { fatalError("a stream that broke") }

        // Leaving the loop and cancelling the task both reach the server.
        for try await _ in relay.watch(input: .init(how: .forever)) { break }
        try await idle("a stream that was left")
        let (started, signal) = AsyncStream<Void>.makeStream()
        let reader = Task {
            for try await _ in relay.watch(input: .init(how: .forever)) { signal.yield(()) }
        }
        for await _ in started { break }
        check(try await relay.open().streams == 1, "the stream is open")
        reader.cancel()
        _ = await reader.result
        try await idle("a cancelled stream")

        var read = 0
        for try await _ in relay.bulk() {
            read += 1
            if read == 5 { break }
            try await Task.sleep(nanoseconds: 100_000_000)
        }
        let pulled = try await relay.open().pulled
        check(!pauses || pulled < 32 * 1024 * 1024, "a slow reader made the server send \(pulled) bytes")
    }

    /// Follows the lamps and turns the next on as soon as the last is seen, `count` times.
    /// `lost` is called when the state it was given is old.
    private func follow(
        _ client: StitchClient, _ count: Int, lost: () -> Void = {}
    ) async throws -> [Bool] {
        let run = UUID().uuidString
        var (next, seen) = (0, [Bool]())
        func turnOn() async throws {
            next += 1
            try await relay.lampOn(input: .init(lamp: "\(run) \(next)"))
        }
        for try await lamps in client.relay.followLamps(apply: { $0.on.append($1.lamp) }) {
            seen.append(lamps.isCurrent)
            guard lamps.isCurrent else {
                lost()
                continue
            }
            if next == 0 {
                try await turnOn()
            } else if lamps.state?.on.contains("\(run) \(next)") == true {
                if next == count { return seen }
                try await turnOn()
            }
        }
        fatalError("the feed ended")
    }

    private func feeds() async throws {
        // Every connection ends after one change, and the reader never hears of it.
        check(try await follow(client, 6).allSatisfy { $0 }, "a feed opened again was called old")
        let gone = Unsteady(client.transport, .away)
        let away = try await follow(StitchClient(transport: gone), 2, lost: gone.heal)
        check(away.contains(false) && away.last == true, "a service that went away: \(away)")
        let slow = Unsteady(client.transport, .late)
        let late = try await follow(StitchClient(transport: slow), 2, lost: slow.heal)
        check(late.filter { !$0 }.count == 1, "a connection that takes long: \(late)")
        guard case .server(let refused) = await failure({
            for try await _ in relay.followLamps(input: .init(closed: true), apply: { _, _ in }) {}
        }) else { fatalError("a feed that is refused") }
        check(refused.code == .forbidden, "\(refused)")
    }
}

/// The connection under test, except that the second stream does not come until the reader has heard of it.
/// Only the newest state waits for a slow reader, so a fault that ends by itself may pass unseen.
private final class Unsteady: StitchTransport, @unchecked Sendable {
    enum Fault { case away, late }

    private let inner: any StitchTransport
    private let fault: Fault
    private let lock = NSLock()
    private var streams = 0
    private var isHealed = false

    init(_ inner: any StitchTransport, _ fault: Fault) { (self.inner, self.fault) = (inner, fault) }

    /// The reader knows, so the connection may come back.
    func heal() { lock.withLock { isHealed = true } }

    private var isBroken: Bool { lock.withLock { streams > 1 && !isHealed } }

    func send(_ request: StitchRequest) async throws -> StitchResponse {
        if request.streams {
            lock.withLock { streams += 1 }
            switch fault {
            case .away: if isBroken { throw StitchClientError.unreachable("away") }
            case .late: while isBroken { try await Task.sleep(nanoseconds: 20_000_000) }
            }
        }
        return try await inner.send(request)
    }
}
