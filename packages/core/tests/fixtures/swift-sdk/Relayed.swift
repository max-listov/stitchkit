import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

@main
struct Relayed {
    static func main() async throws {
        let (base, path) = (URL(string: CommandLine.arguments[1])!, CommandLine.arguments[2])
        func socket(_ path: String) -> StitchClient {
            StitchClient(transport: StitchUnixSocketTransport(path: path), retries: 0)
        }
        func service(_ path: String) -> StitchClient {
            StitchClient(
                transport: StitchServiceTransport(open: ServiceConnection(path: path).open), retries: 0)
        }
        #if canImport(FoundationNetworking)
        let pauses = false
        #else
        let pauses = true
        #endif
        // Its two failures belong to the address, so they are checked where an address is.
        try await Relay(
            client: StitchClient(baseURL: base), absent: socket(path + ".none"),
            broken: socket(path + ".cut"), pauses: pauses
        ).run()
        print("URLSession passed")
        try await Relay(client: socket(path), absent: socket(path + ".none"), broken: socket(path + ".cut")).run()
        print("Unix socket passed")
        try await Relay(client: service(path), absent: service(path + ".none"), broken: service(path + ".cut")).run()
        print("Service calls passed")
        try await own(path)
        print("Errors passed")
    }

    struct Denied: Error {}

    /// What only a connection of named services can say.
    static func own(_ path: String) async throws {
        func call(_ error: any Error) async -> any Error {
            let client = StitchClient(transport: StitchServiceTransport { _, _, _, _, _ in throw error })
            do {
                _ = try await client.relay.text(input: .init(length: 1), timeout: 60)
            } catch { return error }
            fatalError("expected a failure")
        }
        guard await call(Denied()) is Denied else { fatalError("an error of the connection") }
        guard case StitchClientError.timedOut(30) = await call(URLError(.timedOut))
        else { fatalError("a timeout of the other side") }
        guard await call(CancellationError()) is CancellationError else { fatalError("cancelled") }
    }
}
