import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// What an application writes to carry requests its own way.
struct Recorded: StitchTransport {
    let answer: @Sendable (StitchRequest) async throws -> StitchResponse
    func send(_ request: StitchRequest) async throws -> StitchResponse { try await answer(request) }
}

@main
struct Check {
    static func main() async throws {
        let client = StitchClient(transport: Recorded { request in
                let data: Data
                switch request.method {
                case "GET":
                    precondition(request.target == "/items/a%2Fb%3F%23%25?label=x%20y%2B%26&tags=a&tags=b")
                    precondition(request.body == nil)
                    data = Data(#"{"title":"Sample","internal":true}"#.utf8)
                case "PATCH":
                    precondition(request.target == "/items/item")
                    precondition(request.headers["Content-Type"] == "application/json")
                    let body = try JSONSerialization.jsonObject(with: request.body!) as? [String:String]
                    precondition(body == ["title":"Changed"])
                    data = Data(#"{"ok":true}"#.utf8)
                default: fatalError("unexpected method")
                }
                return StitchResponse(status: 200, body: data)
            })
        let item = try await client.items.read(params: .init(id: "a/b?#%"), input: .init(label: "x y+&", tags: ["a","b"]))
        precondition(item.title == "Sample")
        let updated = try await client.items.update(params: .init(id: "item"), input: .init(title: "Changed"))
        precondition(updated.ok)
        do {
            _ = try await client.items.read(params: .init(id: ".."), input: .init(label: "denied"))
            fatalError("accepted dot segment")
        } catch StitchClientError.invalidRequest {}

        let snapshots = StitchSnapshotClient(transport: StitchURLSessionTransport(
            baseURL: URL(string: "https://example.test/api/")!,
            authorize: { original in
                var request = original
                request.setValue("Bearer fixture", forHTTPHeaderField: "Authorization")
                return request
            }))
        let request = try await snapshots.stateRequest()
        precondition(request.url?.absoluteString == "wss://example.test/api/updates/state")
        precondition(request.value(forHTTPHeaderField: "Authorization") == "Bearer fixture")
        let decoder = JSONDecoder()
        let frame = Data(#"{"mode":"ready","items":[{"id":7}],"note":null,"extra":null}"#.utf8)
        let state = try decoder.decode(API.StateSnapshot.self, from: frame)
        precondition(state.mode.rawValue == "ready" && state.items[0].id == 7)
        precondition(state.note == nil && state.label == nil)
        let encoded = try JSONSerialization.jsonObject(with: JSONEncoder().encode(state)) as? [String:Any]
        // What came as null is null, what did not come is absent, and both go out as they came.
        precondition(encoded?["note"] is NSNull && encoded?["label"] == nil)
        precondition(state.extra == .some(nil) && encoded?["extra"] is NSNull)
        let silent = try decoder.decode(
            API.StateSnapshot.self, from: Data(#"{"mode":"ready","items":[],"note":null}"#.utf8))
        let again = try JSONSerialization.jsonObject(with: JSONEncoder().encode(silent)) as? [String:Any]
        precondition(silent.extra == nil && silent.extra != .some(nil) && again?["extra"] == nil)
        for bad in [
            #"{"mode":"busy","items":[]}"#,
            #"{"mode":"busy","items":[],"note":null,"label":null}"#,
            #"{"mode":"busy","items":[{"id":"bad"}],"note":null}"#
        ] {
            do {
                _ = try decoder.decode(API.StateSnapshot.self, from: Data(bad.utf8))
                fatalError("accepted malformed frame")
            } catch is DecodingError {}
        }
        // A boolean literal is stated by the caller, sent as a boolean, and held to in an answer.
        let sent = try JSONEncoder().encode(API.ControlConfirmInput(acknowledged: true, dryRun: false))
        let stated = try decoder.decode(StitchJSON.self, from: sent)
        precondition(stated == .object(["acknowledged": .bool(true), "dryRun": .bool(false)]))
        for (answer, accepted) in [("{\"done\":true}", true), ("{\"done\":true,\"again\":null}", true),
                                   ("{\"done\":false}", false), ("{\"done\":true,\"again\":true}", false),
                                   ("{\"done\":\"true\"}", false)] {
            let read = try? decoder.decode(API.ControlConfirmOutput.self, from: Data(answer.utf8))
            precondition((read != nil) == accepted, answer)
        }
        let newer = try decoder.decode(
            API.StateSnapshot.self, from: Data(#"{"mode":"later","items":[],"note":null,"added":[1]}"#.utf8))
        precondition(newer.mode == .unrecognized("later"))
        try await repeats()
        try await stubs()
        let exact = try decoder.decode(StitchJSON.self, from: Data("[9007199254740993,1.5]".utf8))
        precondition(exact == .array([.integer(9_007_199_254_740_993), .number(1.5)]))
        precondition(Date(stitch: "2026-12-22T10:00:00.250Z")?.timeIntervalSince1970 == 1_797_933_600.25)
        precondition(Date(stitch: "2026-12-22T14:00:00+04:00")?.timeIntervalSince1970 == 1_797_933_600)
        precondition(Date(stitch: "yesterday") == nil)
        print("Swift HTTP, authorization, projection, WebSocket request, Codable and three rejected frames passed")
    }
    /// Only an operation the contract calls repeatable is sent again, and all of it within one timeout.
    static func repeats() async throws {
        let sent = Sent()
        func client(failing times: Int, _ error: StitchClientError) -> API.ControlService {
            StitchClient(transport: Recorded { request in
                guard await sent.add(request.operation) > times else { throw error }
                return StitchResponse(status: 200, body: Data("7".utf8))
            }).control
        }
        let peeked = try await client(failing: 2, .interrupted("lost")).peek()
        var count = await sent.reset()
        precondition(peeked == 7 && count == 3)
        for (call, expected) in [("count", 1), ("peek", 3)] {
            do {
                let control = client(failing: 9, .unreachable("down"))
                _ = try await call == "count" ? control.count() : control.peek()
                fatalError("answered")
            } catch StitchClientError.unreachable {}
            count = await sent.reset()
            precondition(count == expected, "\(call) was sent \(count) times")
        }
        let started = Date()
        do {
            _ = try await client(failing: 9, .unreachable("down")).peek(timeout: 0.05)
            fatalError("answered")
        } catch StitchClientError.timedOut {}
        precondition(Date().timeIntervalSince(started) < 1)
    }

    static func stubs() async throws {
        let control = StitchClient(transport: StitchStubTransport()
            .on(API.ControlService.sessionList) { _ in
                .init(sessions: [], totals: ["a": 1], outcomes: [], value: .number(1), extra: .null)
            }
            .on(API.ControlService.fail) { request in
                let input = try request.input(as: API.ControlFailInput.self)
                throw StitchServerError(status: 409, code: .sessionBusy, message: input.how)
            }
            .on(API.ControlService.watch) { _ in
                [.gone(.init(target: .init(machine: "m", session: "s")))]
            }).control
        let list = try await control.sessionList()
        precondition(list.totals == ["a": 1])
        do {
            _ = try await control.fail(input: .init(how: "stubbed"))
            fatalError("answered")
        } catch StitchClientError.server(let refusal) where refusal.code == .sessionBusy {
            precondition(refusal.message == "stubbed")
        }
        var events = 0
        for try await event in control.watch() {
            guard case .gone = event else { fatalError("\(event)") }
            events += 1
        }
        precondition(events == 1)
        // An open stream, then the server's own way to end it.
        let failing = StitchClient(transport: StitchStubTransport()
            .on(API.ControlService.watch) { _ in
                AsyncThrowingStream { continuation in
                    continuation.yield(.gone(.init(target: .init(machine: "m", session: "s"))))
                    continuation.finish(throwing: StitchServerError(code: "GONE", retryable: true))
                }
            }
            .on(API.ControlService.count) { _ in throw StitchServerError(code: .notFound) }).control
        do {
            for try await _ in failing.watch() { events += 1 }
            fatalError("ended")
        } catch StitchClientError.server(let refusal) {
            precondition(events == 2 && refusal.code == "GONE" && refusal.retryable == true && refusal.status == nil)
        }
        do {
            _ = try await failing.count()
            fatalError("answered")
        } catch StitchClientError.server(let refusal) {
            precondition(refusal.status == 500 && refusal.code == .notFound)
        }
        do {
            _ = try await control.peek()
            fatalError("answered")
        } catch StitchClientError.invalidRequest {}
    }
}

actor Sent {
    private var count = 0
    func add(_ operation: String) -> Int {
        count += 1
        return count
    }
    func reset() -> Int {
        defer { count = 0 }
        return count
    }
}
