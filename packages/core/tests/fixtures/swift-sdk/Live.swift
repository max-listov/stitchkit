import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

func check(_ condition: Bool, _ what: String, line: Int = #line) {
    guard condition else { fatalError("line \(line): \(what)") }
}

@main
struct Live {
    static let target = API.SessionAddress(machine: "m", session: "s")

    static func main() async throws {
        let base = URL(string: CommandLine.arguments[1])!
        let socket = CommandLine.arguments[2]
        #if canImport(FoundationNetworking)
        let pauses = false
        #else
        let pauses = true
        #endif
        for (name, client, pausing) in [
            ("URLSession", StitchClient(baseURL: base), pauses),
            ("Unix socket", StitchClient(transport: StitchUnixSocketTransport(path: socket)), true),
        ] {
            try await values(client.control)
            try await refusals(client.control)
            try await literals(client.control)
            try await streams(client.control, base)
            try await feeds(client.control)
            try await limits(client.control, base, pausing: pausing)
            print("\(name): values, refusals and streams passed")
        }
        try await connections(base, socket)
        print("Connections passed")
    }

    static func values(_ control: API.ControlService) async throws {
        let list = try await control.sessionList()
        check(list.protocol == 1 && list.sessions.count == 2 && list.totals == ["a": 1.5], "list")
        let first = list.sessions[0]
        check(first.target == target && first.agent == .openCode && first.self_ == "me", "session")
        check(first.default && first.exitCode == nil && first.label == nil, "reserved names")
        check(first.parent == nil && list.sessions[1].parent == target, "optional parent")
        check(list.sessions[1].label?.count == 200_000, "a body of several reads")
        guard case .probedOk = list.outcomes[0], case .probedNotOk(let failed) = list.outcomes[1],
              case .skipped = list.outcomes[2], failed.error == "no"
        else { fatalError("outcomes \(list.outcomes)") }
        check(list.value == .array(["x"]), "a union by JSON type")
        check(list.extra["nested"] == .array([.integer(1), .null]), "open value")

        // An absent field, an explicit null and a value are three different things.
        var input = API.ControlSessionSendInput(
            target: target, authorization: nil, options: .codex(.init(mode: .plan)),
            answers: ["q": ["a", "b"]])
        var sent = try await control.sessionSend(params: .init(machine: "a/b ü"), input: input)
        check(sent.accepted && sent.options == .codex(.init(mode: .plan)), "send")
        check(sent.received["authorization"] == .null && sent.received["note"] == nil, "null and absent")
        check(sent.received["urgent"] == .bool(false), "a default is the server's")
        check(sent.received["target"]?["kind"] == .string("managed"), "a literal is written")
        input.note = .some(nil)
        input.authorization = "me"
        sent = try await control.sessionSend(params: .init(machine: "m"), input: input)
        check(sent.received["note"] == .null && sent.received["authorization"] == .string("me"), "null note")
        for value in API.ErrorValueError.allCases {
            let odd = API.ControlAwkwardInput(
                self_: "1", init_: "2", type: "3", hash: "4", hashValue_: "5", encode: "6", description: "7",
                decoder: nil, encoder: "8", container: "9", codingKeys: "10", x_a_2d_b: "11", x_a_5f_b: "12",
                _1st: "13", in: "14", data: .init(string: "15"), error: .init(error: value))
            let back = try await control.awkward(input: odd)
            check(try JSONDecoder().decode(API.ControlAwkwardInput.self, from: JSONEncoder().encode(back)) == odd, "awkward names")
        }
        try await control.remove(params: .init(id: "gone"))
    }

    static func failure(_ work: () async throws -> Void) async -> StitchClientError {
        do {
            try await work()
        } catch let error as StitchClientError {
            return error
        } catch {
            fatalError("unexpected \(error)")
        }
        fatalError("expected a failure")
    }

    static func refusals(_ control: API.ControlService) async throws {
        guard case .server(let busy) = await failure({ _ = try await control.fail(input: .init(how: "busy")) })
        else { fatalError("busy") }
        check(busy.status == 409 && busy.code == .sessionBusy && busy.message == "The session is busy", "\(busy)")
        check(busy.retryable == true && busy.details?["run"] == .integer(7), "\(busy)")
        guard case .http(502) = await failure({ _ = try await control.fail(input: .init(how: "proxy")) })
        else { fatalError("proxy") }
        guard case .undecodable("control.fail", "sessions[1].self", _) =
            await failure({ _ = try await control.fail(input: .init(how: "malformed")) })
        else { fatalError("malformed") }
        guard case .undecodable("control.fail", "sessions[0].target.kind", #"expected "managed""#) =
            await failure({ _ = try await control.fail(input: .init(how: "broken-promise")) })
        else { fatalError("another value of a literal") }
        guard case .undecodable("control.fail", "", _) =
            await failure({ _ = try await control.fail(input: .init(how: "not-json")) })
        else { fatalError("not JSON") }

        let newer = try await control.fail(input: .init(how: "newer"))
        check(newer.sessions[0].agent == .unrecognized("later"), "a newer value")
        check(try JSONEncoder().encode(newer.sessions[0].agent) == Data(#""later""#.utf8), "goes back as it came")

        let started = Date()
        guard case .timedOut(0.2) = await failure({
            _ = try await control.fail(input: .init(how: "slow"), timeout: 0.2)
        }) else { fatalError("own timeout") }
        guard case .timedOut(1.5) = await failure({ _ = try await control.fail(input: .init(how: "slow")) })
        else { fatalError("contract timeout") }
        check(Date().timeIntervalSince(started) < 3, "timeouts end the exchange")

        let slow = Task { try await control.fail(input: .init(how: "slow"), timeout: 60) }
        try await Task.sleep(nanoseconds: 100_000_000)
        slow.cancel()
        guard case .failure(let error) = await slow.result, error is CancellationError
        else { fatalError("cancellation") }
    }

    static func literals(_ control: API.ControlService) async throws {
        func answer(_ how: String) async throws -> API.ControlLiteralsOutput {
            try await control.literals(input: .init(how: how))
        }
        let good = try await answer("{}")
        check(good.list == ["on"] && good.map == ["a": 1, "b": nil], "literals in place")
        guard case .auto = good.choice, case .number(2.5) = try await answer(#"{"choice":2.5}"#).choice,
              case .unrecognized(.string("later")) = try await answer(#"{"choice":"later"}"#).choice
        else { fatalError("a literal beside a number") }
        for (how, path) in [(#"{"list":["on","off"]}"#, "list"), (#"{"map":{"a":2}}"#, "map"),
                            (#"{"maybe":[true,false]}"#, "maybe")] {
            guard case .undecodable(_, path, _) = await failure({ _ = try await answer(how) })
            else { fatalError("a broken promise in \(path)") }
        }
        check(try await control.yes(input: .init(how: "true")), "a literal answer")
        guard case .undecodable = await failure({ _ = try await control.yes(input: .init(how: "false")) })
        else { fatalError("no is not yes") }
        let marks = try await control.marks()
        guard case .name(let named) = marks[0], case .url = marks[1], named.name == "n",
              case .unrecognized(let both) = marks[2], both["name"] == .string("n"), both["url"] == .string("u")
        else { fatalError("\(marks)") }
    }

    /// What a stream may cost: memory, time and a second reader.
    static func limits(_ control: API.ControlService, _ base: URL, pausing: Bool) async throws {
        // More than once: a pause that only asks for one is sometimes granted.
        for _ in 0..<3 {
            var read = 0
            for try await _ in control.bulk() {
                read += 1
                if read == 5 { break }
                try await Task.sleep(nanoseconds: 100_000_000)
            }
            let (data, _) = try await URLSession.shared.data(from: base.appendingPathComponent("pulled"))
            let pulled = Int(String(decoding: data, as: UTF8.self))!
            check(!pausing || pulled < 32 * 1024 * 1024, "a slow reader made the server send \(pulled) bytes")
        }

        #if canImport(FoundationNetworking)
        if !pausing {
            // It cannot pause, so it gives the stream up instead of keeping all of it.
            var kept = 0
            guard case .interrupted("the reader is too far behind") = await failure({
                for try await _ in control.bulk() {
                    kept += 1
                    if kept == 1 { try await Task.sleep(nanoseconds: 2_000_000_000) }
                }
            }) else { fatalError("a reader far behind") }
            check(kept < 1200, "\(kept) items of 64 KB were kept")
        }
        #endif

        let asked = Date()
        let silent = await failure({
            for try await _ in control.watchOne(input: .init(target: target, how: "silent"), silence: 0.3) {}
        })
        guard case .interrupted("the stream was silent for 0.3 s, without a heartbeat") = silent
        else { fatalError("a silent stream: \(silent)") }
        check(Date().timeIntervalSince(asked) < 3, "silence is measured here, not by the server")
        var ticks = 0
        guard case .undecodable = await failure({ for try await _ in control.ticks() { ticks += 1 } }), ticks == 1
        else { fatalError("a tock is no tick") }
        let quiet = Task {
            for try await _ in control.watchOne(input: .init(target: target, how: "forever"), silence: 0.3) {}
        }
        try await Task.sleep(nanoseconds: 900_000_000)
        check(try await openStreams(base) == 1, "heartbeats keep a quiet stream open")
        quiet.cancel()
        _ = await quiet.result
        try await allClosed(base)

        let shared = control.bulk()
        let readers = (0..<2).map { _ in
            Task { () -> Bool in
                var count = 0
                do {
                    for try await _ in shared {
                        count += 1
                        if count == 50 { return true }
                    }
                } catch StitchClientError.invalidRequest { return false }
                return false
            }
        }
        for reader in readers { _ = try await reader.value }
    }

    static func openStreams(_ base: URL) async throws -> Int {
        let (data, _) = try await URLSession.shared.data(from: base.appendingPathComponent("open-streams"))
        return Int(String(decoding: data, as: UTF8.self))!
    }

    static func allClosed(_ base: URL) async throws {
        for _ in 0..<100 {
            if try await openStreams(base) == 0 { return }
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        fatalError("a stream stayed open")
    }

    static func streams(_ control: API.ControlService, _ base: URL) async throws {
        var seen: [API.ControlWatchItem] = []
        for try await event in control.watch() { seen.append(event) }
        guard seen.count == 2, case .session(let opened) = seen[0], opened.session.agent == .openCode,
              case .gone(let gone) = seen[1], gone.target == target
        else { fatalError("\(seen)") }

        func follow(_ how: String) -> AsyncThrowingStream<API.ControlWatchItem, any Error> {
            control.watchOne(input: .init(target: target, how: how))
        }
        guard case .server(let refused) = await failure({ for try await _ in follow("error") {} })
        else { fatalError("error frame") }
        check(refused.status == nil && refused.code == "BUSY" && refused.retryable == true, "\(refused)")
        guard case .server(let forbidden) = await failure({ for try await _ in follow("refused") {} })
        else { fatalError("refused stream") }
        check(forbidden.status == 403 && forbidden.code == .forbidden, "\(forbidden)")
        var items = 0
        guard case .interrupted = await failure({ for try await _ in follow("cut") { items += 1 } }), items == 1
        else { fatalError("a stream without its end") }
        guard case .undecodable("control.watch.one", "target.machine", _) = await failure({
            for try await event in follow("newer") {
                guard case .unrecognized(let value) = event else { fatalError("\(event)") }
                check(value["event"] == .string("moved"), "a newer event")
            }
        }) else { fatalError("newer stream") }

        // Cancelling the task, and leaving the loop, both close the connection.
        let (started, signal) = AsyncStream<Void>.makeStream()
        let reader = Task {
            for try await _ in follow("forever") { signal.yield(()) }
        }
        for await _ in started { break }
        check(try await openStreams(base) == 1, "the stream is open")
        reader.cancel()
        _ = await reader.result
        try await allClosed(base)
        for try await _ in follow("forever") { break }
        try await allClosed(base)
    }

    /// The state is followed across a service that stops and comes back having forgotten a lamp.
    static func feeds(_ control: API.ControlService) async throws {
        var seen: [String] = []
        for try await lamps in control.followLamps(params: .init(floor: "1"), apply: { $0.on[$1.lamp] = $1.on }) {
            let on = (lamps.state?.on ?? [:]).filter(\.value).keys.sorted().joined(separator: "+")
            seen.append((lamps.isCurrent ? "" : "old ") + on)
            if seen.count == 6 { break }
        }
        check(seen == ["desk+hall", "desk", "desk+hall", "old desk+hall", "", ""], "\(seen)")
        guard case .server(let refused) = await failure({
            for try await _ in control.followLamps(params: .init(floor: "closed"), apply: { _, _ in }) {}
        }) else { fatalError("a feed that is refused") }
        check(refused.code == .forbidden, "\(refused)")
    }

    static func connections(_ base: URL, _ socket: String) async throws {
        // Nothing was sent to the dead port, but the first server had the call already.
        guard case .interrupted = await failure({
            _ = try await StitchClient(baseURL: base).control.fail(input: .init(how: "redirect"))
        }) else { fatalError("redirect") }
        let nowhere = StitchClient(baseURL: URL(string: "http://127.0.0.1:9")!)
        for client in [nowhere, StitchClient(transport: StitchUnixSocketTransport(path: socket + ".missing"))] {
            guard case .unreachable = await failure({ _ = try await client.control.sessionList() })
            else { fatalError("unreachable") }
        }
        let cut = StitchClient(transport: StitchUnixSocketTransport(path: socket + ".cut"))
        guard case .interrupted = await failure({ _ = try await cut.control.sessionList() })
        else { fatalError("interrupted") }
        let long = StitchClient(transport: StitchUnixSocketTransport(path: String(repeating: "x", count: 200)))
        guard case .invalidRequest = await failure({ _ = try await long.control.sessionList() })
        else { fatalError("a long path") }
        let slow = StitchClient(transport: StitchUnixSocketTransport(path: socket + ".slow"))
        check(try await slow.control.fail(input: .init(how: ""), timeout: 10).sessions.count == 1, "small pieces")
        let early = StitchClient(transport: StitchUnixSocketTransport(path: socket + ".early"))
        let large = String(repeating: "x", count: 4 * 1024 * 1024)
        check(try await early.control.fail(input: .init(how: large), timeout: 10).sessions.isEmpty, "an early answer")
        // Many calls at once, with a body larger than a socket buffer.
        let unix = StitchClient(transport: StitchUnixSocketTransport(path: socket))
        try await withThrowingTaskGroup(of: Bool.self) { group in
            for index in 0..<50 {
                group.addTask {
                    let note = String(repeating: "é", count: 150_000) + String(index)
                    let sent = try await unix.control.sessionSend(
                        params: .init(machine: "m"),
                        input: .init(target: target, authorization: nil, note: note))
                    return sent.received["note"] == .string(note)
                }
            }
            for try await same in group { check(same, "a large body") }
        }
    }
}
