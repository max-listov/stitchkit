import AppKit
import Observation
import ServiceManagement

/// Whether macOS starts the app when the person logs in.
///
///     let login = StitchLoginItem()
///     login.startQuietly()
@MainActor @Observable
final class StitchLoginItem {
    enum State: Equatable {
        case on
        case off
        /// The person has to allow it in System Settings, or has forbidden it there.
        case needsApproval
        /// The app is not in an Applications folder: a build in a checkout, or a disk image.
        case notInstalled
    }

    struct NotInstalled: LocalizedError {
        let app: String
        var errorDescription: String? {
            "Move \(app) to the Applications folder to open it at login."
        }
    }

    /// What the item needs from macOS. A check hands over its own.
    @MainActor
    struct System {
        var status: () -> SMAppService.Status = { SMAppService.mainApp.status }
        var register: () throws -> Void = { try SMAppService.mainApp.register() }
        var unregister: () throws -> Void = { try SMAppService.mainApp.unregister() }
        var disableRelaunch: () -> Void = { NSApplication.shared.disableRelaunchOnLogin() }
        var bundle = Bundle.main.bundleURL
        var defaults = UserDefaults.standard
    }

    /// The setting as it was read last. The person can also change it in System Settings, so call
    /// `refresh` when the switch appears.
    private(set) var state: State

    @ObservationIgnored private let system: System
    /// Set as soon as the setting was decided once, by the first start or by the person.
    private static let decided = "StitchLoginItemDecided"

    init(system: System = System()) {
        self.system = system
        state = Self.read(system)
    }

    func refresh() { state = Self.read(system) }

    /// After a login the app stands in the menu bar only. Call it once while the app starts; without
    /// it macOS brings the app back as it was, with its window if there was one.
    ///
    /// macOS then no longer opens the app again by itself, and the item takes that over: it is turned
    /// on at the first start of the installed app. Later starts and updates leave the person's choice
    /// alone, and an app outside an Applications folder is never registered.
    func startQuietly() {
        system.disableRelaunch()
        refresh()
        guard state != .notInstalled, !system.defaults.bool(forKey: Self.decided) else { return }
        // The status does not tell who decided: macOS answers `notRegistered` to an app that was
        // turned off, and also to one that was never registered but has a service of its own.
        // A refusal by macOS leaves the decision to the next start.
        if state == .off, (try? system.register()) == nil { return refresh() }
        system.defaults.set(true, forKey: Self.decided)
        refresh()
    }

    /// The person's own choice. Throws what macOS answers; `needsApproval` is changed only in
    /// System Settings, which `openSettings` shows.
    func set(_ on: Bool) throws {
        defer { refresh() }
        refresh()
        guard state != .notInstalled else { throw NotInstalled(app: StitchApp.name) }
        system.defaults.set(true, forKey: Self.decided)
        guard state != (on ? .on : .off) else { return }
        if on { try system.register() } else { try system.unregister() }
    }

    static func openSettings() { SMAppService.openSystemSettingsLoginItems() }

    private static func read(_ system: System) -> State {
        guard isInstalled(system.bundle) else { return .notInstalled }
        return switch system.status() {
        case .enabled: .on
        case .requiresApproval: .needsApproval
        case .notRegistered, .notFound: .off
        @unknown default: .off
        }
    }

    /// Both Applications folders count, and the folders in them.
    static func isInstalled(_ bundle: URL) -> Bool {
        let path = bundle.resolvingSymlinksInPath().path
        return FileManager.default
            .urls(for: .applicationDirectory, in: [.localDomainMask, .userDomainMask])
            .contains { path.hasPrefix($0.resolvingSymlinksInPath().path + "/") }
    }
}
