import Foundation

/// The base of an app's own checks: a program without a test framework, so a run needs only the Swift
/// compiler. No released app compiles this file.
///
///     @main enum Checks: StitchChecks {
///         @MainActor static func main() async throws {
///             group("words") { expect(Clock.duration(1_000) == "1 s", "a second") }
///             finish()
///         }
///     }
nonisolated protocol StitchChecks {}

nonisolated extension StitchChecks {
    static func expect(
        _ isTrue: Bool, _ message: @autoclosure () -> String, file: String = #fileID, line: Int = #line
    ) {
        StitchCheckCount.shared.add(isTrue)
        if !isTrue { say("FAIL \(file):\(line): \(message())") }
    }

    /// One run tells everything: a failure does not keep the others from being checked.
    @MainActor static func group(_ name: String, _ check: @MainActor () throws -> Void) {
        let before = StitchCheckCount.shared.failures
        say("… \(name)")
        do { try autoreleasepool { try check() } } catch { expect(false, "\(name) stopped: \(error)") }
        say("\(StitchCheckCount.shared.failures == before ? "passed" : "FAILED") \(name)")
    }
    /// The same for one that waits: `await group("the service", waiting: service)`.
    @MainActor static func group(
        _ name: String, waiting check: @MainActor () async throws -> Void
    ) async {
        let before = StitchCheckCount.shared.failures
        say("… \(name)")
        do { try await check() } catch { expect(false, "\(name) stopped: \(error)") }
        say("\(StitchCheckCount.shared.failures == before ? "passed" : "FAILED") \(name)")
    }

    /// Not `print`, whose last lines are lost when the run is ended from outside.
    static func say(_ line: String) {
        FileHandle.standardOutput.write(Data("\(line)\n".utf8))
    }

    /// Says the result and ends the program with it. A run that checked nothing is no success.
    static func finish() -> Never {
        let (count, failures) = StitchCheckCount.shared.both
        say(failures == 0 && count > 0 ? "ok, \(count) checks" : "\(failures) of \(count) checks failed")
        exit(failures == 0 && count > 0 ? 0 : 1)
    }
}

nonisolated final class StitchCheckCount: @unchecked Sendable {
    static let shared = StitchCheckCount()
    private let lock = NSLock()
    private var count = (all: 0, failed: 0)

    func add(_ isTrue: Bool) {
        lock.withLock { count = (count.all + 1, count.failed + (isTrue ? 0 : 1)) }
    }
    var both: (Int, Int) { lock.withLock { count } }
    var failures: Int { both.1 }
}

/// Stands for the person at the Mac where the app takes `StitchOwnerCheck.pass`, so no check opens the window
/// of macOS.
@MainActor
final class StitchCheckOwner {
    var agrees = true
    private(set) var asked: [String] = []
    /// Runs once while the window would be open.
    var meanwhile: (() async -> Void)?

    func pass(_ reason: String) async -> Bool {
        asked.append(reason)
        let work = meanwhile
        meanwhile = nil
        await work?()
        return agrees
    }
}
