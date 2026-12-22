import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

private enum CallbackError: Error { case stop }

@main
struct Watch {
    static func main() async throws {
        guard let line = readLine(), let base = URL(string: line), base.host == "127.0.0.1"
        else { fatalError("Missing loopback server") }
        let session = URLSession(configuration: .ephemeral)
        defer { session.invalidateAndCancel() }
        var attempts: [String] = []
        let scenarios = ["401", "403", "503", "4003", "4401", "4403", "1011", "1000",
                         "invalid", "drop", "callback", "cancel"]
        for scenario in scenarios {
            let client = StitchSnapshotClient(transport: .init(baseURL: base, session: session, authorize: { original in
                var req = original
                req.setValue(scenario, forHTTPHeaderField: "X-Scenario")
                req.setValue("Bearer private", forHTTPHeaderField: "Authorization")
                return req
            }))
            var expectedClose = Int(scenario)
            #if os(Linux)
            // Corelibs may map application-defined codes. Compare with a raw
            // socket on the same runtime. Darwin must preserve the wire value.
            if let wire = expectedClose, wire >= 4000 {
                attempts.append(scenario)
                let control = session.webSocketTask(with: try await client.stateRequest())
                control.resume()
                do {
                    _ = try await control.receive()
                    fatalError("Expected a close")
                } catch {
                    precondition(control.closeCode != .invalid)
                    expectedClose = control.closeCode.rawValue
                }
                control.cancel(with: .goingAway, reason: nil)
            }
            #endif
            attempts.append(scenario)
            let (received, signal) = AsyncStream<Void>.makeStream()
            let watch = Task {
                defer { signal.finish() }
                try await client.watchState { state in
                    precondition(state.mode.rawValue == "ready")
                    if scenario == "callback" { throw CallbackError.stop }
                    precondition(scenario == "cancel")
                    signal.yield(())
                }
            }
            var frames = 0
            for await _ in received {
                frames += 1
                // The callback has returned and the next receive is pending.
                try await Task.sleep(nanoseconds: 50_000_000)
                watch.cancel()
            }
            do {
                try await watch.value
                fatalError("Unexpected success")
            } catch is CancellationError {
                precondition(scenario == "cancel" && frames == 1)
            } catch CallbackError.stop {
                precondition(scenario == "callback")
            } catch StitchClientError.undecodable {
                precondition(scenario == "invalid")
            } catch let ended as StitchSnapshotEnded {
                let (status, code) = (ended.httpStatus, ended.closeCode)
                print("\(scenario) HTTP \(String(describing: status)) close \(String(describing: code))")
                switch scenario {
                case "401", "403", "503":
                    precondition(status == Int(scenario) && code == nil)
                case "drop":
                    precondition(code == nil || code == 1006)
                case "4003", "4401", "4403", "1011", "1000":
                    precondition(code == expectedClose)
                default:
                    fatalError("Unexpected transport failure")
                }
            } catch {
                fatalError("Unexpected error kind for \(scenario)")
            }
        }
        var finish = URLRequest(url: base.appendingPathComponent("finish"))
        finish.httpMethod = "POST"
        finish.httpBody = Data(attempts.joined(separator: ",").utf8)
        let (_, response) = try await session.data(for: finish)
        precondition((response as? HTTPURLResponse)?.statusCode == 204)
        print("All \(scenarios.count) scenarios passed, no retries or open sockets")
    }
}
