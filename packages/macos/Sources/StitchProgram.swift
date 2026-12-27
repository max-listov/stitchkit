import Foundation

/// The command line program that belongs to the app. It does what the running service cannot do to
/// itself: installation, start and stop, updates. The app shows its results.
///
///     let home = StitchProgram(name: "Home", command: ["/Users/example-user/.local/bin/home"])
///     let status = try await home.run(["service", "status"])
nonisolated struct StitchProgram: Equatable, Sendable {
    /// Why nothing came of it, in words for the person.
    struct Refusal: LocalizedError, Equatable {
        var reason: String
        /// What the program ended with. nil: it did not run.
        var status: Int32?
        var errorDescription: String? { reason }
    }

    var name: String
    /// The program and what always stands before the arguments, such as the file of a checkout after Bun.
    var command: [String]
    /// Added to the environment of the app, which has a shorter `PATH` than a terminal.
    var environment: [String: String] = [:]

    /// Everything that the command names is on this Mac.
    var isInstalled: Bool {
        !command.isEmpty
            && command.allSatisfy { !$0.hasPrefix("/") || FileManager.default.fileExists(atPath: $0) }
    }

    /// The program ready to start, for a conversation with it that `run` is too short for.
    func process(_ arguments: [String]) throws -> Process {
        guard isInstalled, let program = command.first else {
            throw Refusal(reason: "The \(name) program is not on this Mac.")
        }
        let process = Process()
        process.executableURL = URL(filePath: program)
        process.arguments = command.dropFirst() + arguments
        if !environment.isEmpty {
            process.environment = ProcessInfo.processInfo.environment.merging(environment) { $1 }
        }
        return process
    }

    /// Runs one command with `--json` and without questions, and returns its answer. `accepts` are the
    /// codes that are an answer too: a check that found a problem ends with 1.
    func run(_ arguments: [String], input: Data? = nil, accepts: Set<Int32> = [0]) async throws -> Data {
        // Files instead of pipes: an update closes this app, and the program must finish without a reader.
        let folder = FileManager.default.temporaryDirectory
            .appending(path: "stitch-program-\(UUID().uuidString)")
        try FileManager.default.createDirectory(
            at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        defer { try? FileManager.default.removeItem(at: folder) }
        let (output, errors) = (folder.appending(path: "output"), folder.appending(path: "errors"))
        for file in [output, errors] { try Data().write(to: file) }
        let process = try process(arguments + ["--json"])
        process.standardOutput = try FileHandle(forWritingTo: output)
        process.standardError = try FileHandle(forWritingTo: errors)
        let source = Pipe()
        process.standardInput = input == nil ? FileHandle.nullDevice : source
        let status: Int32 = try await withCheckedThrowingContinuation { continuation in
            process.terminationHandler = { continuation.resume(returning: $0.terminationStatus) }
            do {
                try process.run()
                guard let input else { return }
                // A program that has already ended must not end the app.
                _ = fcntl(source.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1)
                try? source.fileHandleForWriting.write(contentsOf: input)
                try? source.fileHandleForWriting.close()
            } catch {
                process.terminationHandler = nil
                continuation.resume(
                    throwing: Refusal(
                        reason: "The \(name) program did not start. \(error.localizedDescription)"))
            }
        }
        guard accepts.contains(status) else {
            let reason = Self.reason(try Data(contentsOf: errors))
            throw Refusal(
                reason: reason ?? "The \(name) program ended without a result.", status: status)
        }
        return try Data(contentsOf: output)
    }

    private struct Answer: Decodable {
        struct Details: Decodable { let message: String? }
        let error: String
        let details: Details?
        let hint: String?
        enum CodingKeys: String, CodingKey { case error, details, hint = "_hint" }
    }

    /// A program of StitchKit explains a refusal in JSON. Anything else it says is for its log.
    static func reason(_ errors: Data) -> String? {
        let text = String(decoding: errors, as: UTF8.self)
        guard let start = text.firstIndex(of: "{"), let end = text.lastIndex(of: "}"), start < end,
            let answer = try? JSONDecoder().decode(Answer.self, from: Data(text[start...end].utf8))
        else { return nil }
        // Not every refusal has words of its own. Then its code is all there is to say.
        return [answer.details?.message ?? answer.error, answer.hint].compactMap { $0 }
            .joined(separator: " ")
    }
}
