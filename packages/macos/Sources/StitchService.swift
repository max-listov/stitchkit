import Foundation
import Observation

/// The background service on this Mac, for the settings of the app. launchd owns it, so it goes on when
/// the app is closed. The program of the app does the work, because it knows how to wait for the service
/// to end and to answer; this never calls `launchctl` past it.
///
///     let service = StitchService(label: "com.example.home", program: home)
///     await service.refresh()
///     try await service.perform(.restart)
@MainActor @Observable
final class StitchService {
    /// What `MacosService` of `stitchkit/service-host/macos` answers.
    nonisolated struct Status: Decodable, Equatable, Sendable {
        /// launchd starts it when the person logs in.
        var installed: Bool
        var running: Bool
        var pid: Int32?
        /// An installation was cut off halfway: nobody stopped the service, and `install` finishes it.
        var unfinished: Bool
        /// Why the last process ended, in the words of launchd.
        var lastExit: String?
        var plistPath: String
        var logPath: String
        /// It still runs from an earlier place, and an installation moves it.
        var movePending: Bool
    }

    nonisolated enum Action: String, CaseIterable, Sendable {
        case install, start, stop, restart, uninstall
    }

    /// nil: nobody has asked yet, or the program did not say.
    private(set) var status: Status?
    /// Why the last reading gave no status, in words for the person: the refusal of the program, or the
    /// field that its answer lacks. nil after a reading that gave one, and before the first.
    private(set) var statusFailure: String?
    /// What the program said, for the fields that only this app knows.
    private var answer: Data?
    /// What goes on now.
    private(set) var working: Action?
    /// How the service is, in the one word that a person needs.
    nonisolated enum Condition: Sendable {
        case unknown, notInstalled, running, stopped
        /// `install` finishes the installation, so the button beside it says that and not “Start”.
        case unfinished
    }
    var condition: Condition {
        guard let status else { return .unknown }
        if status.unfinished { return .unfinished }
        if !status.installed { return .notInstalled }
        return status.running ? .running : .stopped
    }

    /// The person stopped it, or is changing it now: a service that does not answer is then no problem.
    var isSilenceExpected: Bool { pauses > 0 || isStoppedByPerson }
    private var pauses = 0
    private var isStoppedByPerson = false

    @ObservationIgnored private let label: String
    @ObservationIgnored private let program: StitchProgram
    @ObservationIgnored private let arguments: (Action?) -> [String]

    /// `arguments` are the words of the command line for an action, and for nil those that ask for the
    /// status.
    init(
        label: String, program: StitchProgram,
        arguments: @escaping (Action?) -> [String] = { ["service", $0?.rawValue ?? "status"] }
    ) {
        (self.label, self.program, self.arguments) = (label, program, arguments)
    }

    /// Whether launchd has a definition of it, without asking the program. For the first picture of the
    /// app, which cannot wait.
    var hasDefinition: Bool {
        let agents = URL.libraryDirectory.appending(path: "LaunchAgents")
        return FileManager.default.fileExists(atPath: agents.appending(path: "\(label).plist").path)
    }

    /// Reads the status. Without an answer it is unknown, and not that of before; `statusFailure` says why.
    func refresh() async {
        do {
            let said = try await program.run(arguments(nil))
            (status, statusFailure) = (try JSONDecoder().decode(Status.self, from: said), nil)
            answer = said
        } catch { (status, statusFailure, answer) = (nil, words(error), nil) }
        if status?.running == true, pauses == 0 { isStoppedByPerson = false }
    }

    /// The answer behind `status` once more, as a type of the app: for what its own program says besides.
    /// The program does not run again. nil while there is no status; a field that is not there is refused
    /// by its name.
    func status<Own: Decodable>(as type: Own.Type) throws -> Own? {
        guard let answer else { return nil }
        do { return try JSONDecoder().decode(type, from: answer) } catch {
            throw StitchProgram.Refusal(reason: words(error), status: 0)
        }
    }

    private func words(_ error: any Error) -> String {
        guard let error = error as? DecodingError else { return error.localizedDescription }
        let asked = "The \(program.name) program was asked for the status of the service"
        switch error {
        case .keyNotFound(let field, _):
            return "\(asked), and its answer has no “\(field.stringValue)”."
        case .typeMismatch(_, let place), .valueNotFound(_, let place):
            guard let field = place.codingPath.last else { fallthrough }
            return "\(asked), and “\(field.stringValue)” in its answer is of another kind."
        default: return "\(asked), and its answer is something else."
        }
    }

    /// Throws the refusal of the program. One action at a time: a second one waits for nothing and is
    /// refused.
    func perform(_ action: Action) async throws {
        guard working == nil else {
            throw StitchProgram.Refusal(reason: "The service is being changed now.")
        }
        working = action
        try await expectSilence {
            defer { working = nil }
            _ = try await program.run(arguments(action))
            isStoppedByPerson = action == .stop || action == .uninstall
        }
    }

    /// For a command of the app's own during which the service pauses too, such as an update. Afterwards it
    /// asks how the service is.
    func expectSilence<Answer>(while work: @MainActor () async throws -> Answer) async rethrows -> Answer {
        pauses += 1
        let answer: Answer
        do { answer = try await work() } catch {
            pauses -= 1
            await refresh()
            throw error
        }
        pauses -= 1
        await refresh()
        return answer
    }
}
