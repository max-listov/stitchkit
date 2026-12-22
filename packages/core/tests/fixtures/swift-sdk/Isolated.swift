import Foundation

/// An application whose own code is on the main actor: calls start there, decoding does not.
@main
struct Isolated {
    static func main() async throws {
        let client = StitchClient(transport: StitchStubTransport()
            .on(API.ControlService.sessionList) { _ in
                .init(sessions: [], totals: [:], outcomes: [], value: .number(1), extra: .null)
            }
            .on(API.ControlService.watch) { _ in [] })
        let list = try await client.control.sessionList()
        for try await _ in client.control.watch() {}
        let probe = StitchClient(transport: Fixed())
        do {
            let _: Probe = try await probe.call(
                StitchOperation<Probe>("probe", "GET", timeout: 1, repeatable: false), "/", timeout: nil)
        } catch { fatalError("\(error)") }
        precondition(list.sessions.isEmpty)
        print("Calls from the main actor decode off the main actor")
    }
}

nonisolated struct Fixed: StitchTransport {
    func send(_ request: StitchRequest) async throws -> StitchResponse {
        StitchResponse(status: 200, body: Data("{}".utf8))
    }
}

nonisolated struct Probe: Codable, Sendable {
    init(from decoder: any Decoder) throws { precondition(!Thread.isMainThread, "decoded on the main actor") }
    func encode(to encoder: any Encoder) throws {}
}
