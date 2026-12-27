import Foundation

/// The most memory this process has held, in bytes.
private func peak() -> Int {
    var usage = rusage()
    #if canImport(Darwin)
    let (status, unit) = (getrusage(RUSAGE_SELF, &usage), 1)
    #else
    let (status, unit) = (getrusage(RUSAGE_SELF.rawValue, &usage), 1024)
    #endif
    guard status == 0 else { fatalError("getrusage: \(errno)") }
    return Int(usage.ru_maxrss) * unit
}

/// Reads one stream for as long as an application would in days, and says how much memory it grew by.
@main
struct Memory {
    static func main() async throws {
        let client = StitchClient(
            transport: StitchUnixSocketTransport(path: CommandLine.arguments[1]))
        let warm = 16 * 1024 * 1024
        let enough = warm + 100 * 1024 * 1024
        var read = 0
        var before = 0
        // Swift keeps a cancelled sleep until its time comes, and every read has one for the silence.
        // A short silence keeps those few hundred bytes a read out of what is measured here.
        for try await item in client.control.bulk(silence: 0.5) {
            read += item.utf8.count
            if before == 0, read >= warm { before = peak() }
            if read >= enough { break }
        }
        guard before > 0, read >= enough else { fatalError("the stream ended after \(read) bytes") }
        print(peak() - before)
    }
}
