import Foundation
import Observation

/// What the service says to its owner, kept current, and what the owner answers.
@MainActor
@Observable
final class Owner {
    private(set) var overview: API.Overview?
    /// `false` while the service is not reached: what is shown is then the last thing it said.
    private(set) var isCurrent = false
    private(set) var problem: String?

    var questions: [API.OverviewQuestion] { overview?.questions ?? [] }
    var programs: [API.OverviewProgram] { overview?.programs ?? [] }

    private let client = StitchClient(
        transport: StitchUnixSocketTransport(path: AppInfo.ownerSocket))

    init() {
        Task { await follow() }
    }

    private func follow() async {
        do {
            for try await view in client.owner.followWatch(apply: { $0 = $1 }) {
                overview = view.state
                isCurrent = view.isCurrent
            }
        } catch {
            isCurrent = false
            problem = text(of: error)
        }
    }

    /// A program can press a button of this app, but it cannot pass Touch ID.
    func allow(_ question: API.OverviewQuestion) async {
        await answer {
            guard try await StitchOwnerCheck.pass(reason: "allow \(question.program) to switch things")
            else { return }
            _ = try await self.client.owner.allow(input: .init(id: question.id))
        }
    }

    func deny(_ question: API.OverviewQuestion) async {
        await answer { _ = try await self.client.owner.deny(input: .init(id: question.id)) }
    }

    func revoke(_ program: API.OverviewProgram) async {
        await answer { _ = try await self.client.owner.revoke(input: .init(id: program.id)) }
    }

    private func answer(_ work: () async throws -> Void) async {
        do {
            try await work()
            problem = nil
        } catch {
            problem = text(of: error)
        }
    }

    private func text(of error: any Error) -> String {
        if case StitchClientError.server(let refusal) = error { return refusal.message ?? "\(refusal.code)" }
        return error.localizedDescription
    }
}
