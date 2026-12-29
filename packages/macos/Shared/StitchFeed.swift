#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// Follows a service for as long as the app wants to know: again when the line was lost, and at once after
/// this Mac slept or the app came back to the screen of an iPhone, because a line from before can look
/// healthy and bring nothing. Keep it: it ends with this object.
///
///     feed = StitchFeed(lost: { store.lose($0) }) {
///         for try await live in client.home.followWatch(apply: Home.apply) { store.receive(live) }
///     }
///     feed.start()
@MainActor
final class StitchFeed {
    private let follow: @MainActor () async throws -> Void
    private let lost: @MainActor (any Error) -> Void
    private let system: NotificationCenter
    private let first: Duration
    private var task: Task<Void, Never>?
    private var wake: (any NSObjectProtocol)?

    #if os(macOS)
    /// Who tells that the app was away, and with which word.
    static var system: NotificationCenter { NSWorkspace.shared.notificationCenter }
    static var cameBack: Notification.Name { NSWorkspace.didWakeNotification }
    #else
    static var system: NotificationCenter { .default }
    static var cameBack: Notification.Name { UIApplication.willEnterForegroundNotification }
    #endif

    /// `follow` runs until the line ends, and is cancelled when a new one takes its place: ask
    /// `Task.isCancelled` before you believe a late answer. `lost` hears why it ended. `system` and
    /// `first`, the pause after a first failure, are for a check.
    init(
        lost: @escaping @MainActor (any Error) -> Void = { _ in },
        system: NotificationCenter = StitchFeed.system,
        first: Duration = .seconds(1), follow: @escaping @MainActor () async throws -> Void
    ) {
        (self.follow, self.lost, self.system, self.first) = (follow, lost, system, first)
    }

    var isFollowing: Bool { task != nil }

    /// Also a new line instead of the one that is there, as after a change of the address. `follow` may call
    /// it too: the next line begins without a pause.
    func start() {
        task?.cancel()
        if wake == nil {
            wake = system.addObserver(
                forName: Self.cameBack, object: nil, queue: .main
            ) { [weak self] _ in MainActor.assumeIsolated { self?.start() } }
        }
        task = Task { [follow, lost, first] in
            var pause = first
            while !Task.isCancelled {
                let began = SuspendingClock.now
                do { try await follow() } catch {
                    guard !Task.isCancelled else { return }
                    lost(error)
                }
                // A line that held for a while was good, and one that never held is not asked every second.
                if began.duration(to: .now) > first * 10 { pause = first }
                try? await Task.sleep(for: pause, clock: .suspending)
                pause = min(pause * 2, first * 10)
            }
        }
    }

    deinit { task?.cancel() }

    func stop() {
        task?.cancel()
        task = nil
        if let wake { system.removeObserver(wake) }
        wake = nil
    }
}
