import AppKit
import Observation
import UserNotifications

/// What a person is told in Notification Center.
nonisolated struct StitchNotice: Equatable, Sendable {
    /// How it comes to the person.
    enum Manner: Sendable {
        /// A banner with the sound of macOS.
        case aloud
        /// A banner without a sound, for an app that plays its own.
        case silent
        /// Only a line in Notification Center, for what the person was told before.
        case listed
    }

    /// An answer that the person can give without opening the app.
    struct Button: Equatable, Sendable {
        /// Its name for the app, which `press` gets.
        var id: String
        var title: String
        /// macOS shows it as something that cannot be taken back.
        var isDangerous = false
        /// The person unlocks the Mac first, for an answer that gives somebody a right.
        var needsUnlock = false
    }

    /// A second notice with the same name takes the place of the first.
    var id: String
    var title: String
    var subtitle = ""
    var body: String
    /// What a click on it opens, in the words of the app. A number goes as its text.
    var place: [String: String] = [:]
    var manner = Manner.aloud
    /// In the order they are shown. The app hears of them by `press` of the start.
    var buttons: [Button] = []
}

/// Notices to the person, with a switch of the app's own beside that of macOS. What is worth a notice
/// is known only to the app.
///
///     let notifications = StitchNotifications()
///     notifications.start { place in window.show(place["section"]) }
///     notifications.post(.init(id: "door", title: "The door is open", body: "Since 10 minutes"))
///
/// It is the only one that names categories to macOS, which keeps one list of them for the whole app.
@MainActor @Observable
final class StitchNotifications: NSObject, UNUserNotificationCenterDelegate {
    /// What it needs from macOS. A check hands over its own.
    @MainActor
    struct System {
        /// Asks the person once; later calls change nothing.
        var ask: @MainActor () async -> Void
        var isBlocked: @MainActor () async -> Bool
        var add: (UNNotificationRequest) -> Void
        var remove: ([String]) -> Void
        var removeAll: () -> Void
        var follow: (any UNUserNotificationCenterDelegate) -> Void
        /// The sets of buttons, all of them each time: the new list takes the place of the last.
        var name: (Set<UNNotificationCategory>) -> Void = { _ in }

        /// Only an app in its bundle has a Notification Center.
        static func macOS() -> System {
            System(
                ask: {
                    let center = UNUserNotificationCenter.current()
                    _ = try? await center.requestAuthorization(options: [.alert, .sound])
                },
                isBlocked: {
                    let settings = await UNUserNotificationCenter.current().notificationSettings()
                    return settings.authorizationStatus == .denied
                },
                add: { UNUserNotificationCenter.current().add($0) },
                remove: {
                    let center = UNUserNotificationCenter.current()
                    center.removeDeliveredNotifications(withIdentifiers: $0)
                },
                removeAll: { UNUserNotificationCenter.current().removeAllDeliveredNotifications() },
                follow: { UNUserNotificationCenter.current().delegate = $0 },
                name: { UNUserNotificationCenter.current().setNotificationCategories($0) })
        }
    }

    private static let setting = "notifications"

    /// The app's own switch.
    private(set) var isOn: Bool
    /// The person has turned the app off in System Settings, which `openSettings` shows.
    private(set) var isBlocked = false
    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private var system: System?
    @ObservationIgnored private var open: (([String: String]) -> Void)?
    @ObservationIgnored private var press: ((String, [String: String]) -> Void)?
    /// Every set of buttons that a notice has had, by its name for macOS.
    @ObservationIgnored private var categories: [String: UNNotificationCategory] = [:]
    /// What waits before it is told, and what was told so and still holds.
    @ObservationIgnored private var late: [String: Task<Void, Never>] = [:]

    /// `isOnAtFirst` holds until the person uses the switch.
    init(isOnAtFirst: Bool = true, defaults: UserDefaults = .standard) {
        self.defaults = defaults
        isOn = defaults.object(forKey: Self.setting) as? Bool ?? isOnAtFirst
        super.init()
    }

    /// Without it nothing is sent, so a build that only looks around stays silent. `open` gets the
    /// `place` of a notice that was clicked, and `press` the name of a button with the `place` of its
    /// notice. A press does not bring the app to the front.
    func start(
        system: System = .macOS(), open: @escaping ([String: String]) -> Void,
        press: ((_ button: String, _ place: [String: String]) -> Void)? = nil
    ) {
        (self.system, self.open, self.press) = (system, open, press)
        system.follow(self)
        if isOn { ask() }
    }

    /// Nothing is sent any more, for a build that hands over to the next one. What was sent stays.
    func stop() {
        late.values.forEach { $0.cancel() }
        (late, system, open, press) = ([:], nil, nil, nil)
    }

    func set(_ on: Bool) {
        isOn = on
        defaults.set(on, forKey: Self.setting)
        if on { ask() } else { system?.removeAll() }
    }

    /// The person can change the switch of macOS at any time, so call it when the settings appear.
    func refresh() {
        guard let system else { return }
        Task { isBlocked = await system.isBlocked() }
    }

    static func openSettings() {
        let id = Bundle.main.bundleIdentifier ?? ""
        let place = "x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=\(id)"
        if let url = URL(string: place) { NSWorkspace.shared.open(url) }
    }

    func post(_ notice: StitchNotice) {
        guard isOn, let system else { return }
        assert(notice.buttons.isEmpty || press != nil, "A notice has buttons and nobody hears them")
        let content = UNMutableNotificationContent()
        content.title = notice.title
        content.subtitle = notice.subtitle
        content.body = notice.body
        content.sound = notice.manner == .aloud ? .default : nil
        if notice.manner == .listed { content.interruptionLevel = .passive }
        content.userInfo = notice.place
        if !notice.buttons.isEmpty { content.categoryIdentifier = category(of: notice.buttons, in: system) }
        system.add(UNNotificationRequest(identifier: notice.id, content: content, trigger: nil))
    }

    /// Tells only what still holds after `patience`: a short break and a restart repair themselves.
    /// `make` is asked then, and nil tells nothing. Until `withdraw` the same name is told once, however
    /// often this is called. The time does not run while the Mac sleeps.
    func post(_ id: String, after patience: Duration, _ make: @escaping () -> StitchNotice?) {
        guard late[id] == nil else { return }
        late[id] = Task { [weak self] in
            try? await Task.sleep(for: patience, clock: .suspending)
            guard !Task.isCancelled, let self else { return }
            guard var notice = make() else {
                late[id] = nil
                return
            }
            notice.id = id
            post(notice)
        }
    }

    /// Takes away what is over, also what still waits.
    func withdraw(_ ids: [String]) {
        for id in ids { late.removeValue(forKey: id)?.cancel() }
        if !ids.isEmpty { system?.remove(ids) }
    }

    /// The name of this set of buttons for macOS, which has to know it before the notice comes.
    private func category(of buttons: [StitchNotice.Button], in system: System) -> String {
        let words = buttons.flatMap { [$0.id, $0.title, "\($0.isDangerous)", "\($0.needsUnlock)"] }
        let name = (["stitch"] + words).joined(separator: "\u{1F}")
        guard categories[name] == nil else { return name }
        let actions = buttons.map { button in
            var options: UNNotificationActionOptions = []
            if button.isDangerous { options.insert(.destructive) }
            if button.needsUnlock { options.insert(.authenticationRequired) }
            return UNNotificationAction(identifier: button.id, title: button.title, options: options)
        }
        categories[name] = UNNotificationCategory(
            identifier: name, actions: actions, intentIdentifiers: [])
        system.name(Set(categories.values))
        return name
    }

    /// What the person did with a notice: a click on it, or on one of its buttons.
    func answer(_ action: String, _ place: [String: String]) {
        switch action {
        case UNNotificationDefaultActionIdentifier: open?(place)
        case UNNotificationDismissActionIdentifier: break
        default: press?(action, place)
        }
    }

    private func ask() {
        guard let system else { return }
        Task {
            await system.ask()
            isBlocked = await system.isBlocked()
        }
    }

    /// How macOS shows it while the app is in front: as at any other time.
    nonisolated static func presentation(
        of content: UNNotificationContent
    ) -> UNNotificationPresentationOptions {
        content.interruptionLevel == .passive ? [.list] : [.banner, .list, .sound]
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        Self.presentation(of: notification.request.content)
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse
    ) async {
        let info = response.notification.request.content.userInfo
        let place = info.reduce(into: [String: String]()) { place, entry in
            if let key = entry.key as? String { place[key] = entry.value as? String }
        }
        let action = response.actionIdentifier
        await answer(action, place)
    }
}
