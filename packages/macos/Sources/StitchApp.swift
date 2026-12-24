import AppKit
import Carbon

/// The life of an app that stays in the menu bar and shows a Dock icon only with a window.
///
///     @main enum Main {
///         @MainActor static func main() {
///             var home: HomeApp?
///             StitchApp.run { app in home = HomeApp(app) }
///         }
///     }
@MainActor
final class StitchApp: NSObject, NSApplicationDelegate {
    static let name =
        Bundle.main.object(forInfoDictionaryKey: "CFBundleName") as? String
        ?? ProcessInfo.processInfo.processName

    /// The words of the ways out, for an app in another language.
    @MainActor
    struct Words {
        var quit = "Quit \(StitchApp.name)"
        var quitOptions = "Quit Options"
        var quitCompletely = "Quit Completely"
    }

    /// Shows the app's window: a click on the Dock icon, the Finder, or a start by the person.
    /// An app without a window leaves it out.
    var open: (() -> Void)?
    /// Closes the window. With it, Quit leaves the app in the menu bar, and Quit Completely ends it.
    var leave: (() -> Void)?
    /// Called once before the process ends, whoever ended it.
    var willEnd: (() -> Void)?
    /// Further items of the Dock menu, above the ways out.
    var dockItems: () -> [NSMenuItem] = { [] }
    var words = Words()

    private let start: (StitchApp) -> Void
    private var endsCompletely = false

    init(start: @escaping (StitchApp) -> Void) { self.start = start }

    /// Runs the app until it ends. `start` is called when macOS has finished launching it.
    static func run(_ start: @escaping (StitchApp) -> Void) {
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let life = StitchApp(start: start)
        app.delegate = life
        withExtendedLifetime(life) { app.run() }
    }

    /// The app was started by the login and not by the person, so no window should open.
    /// It is known only while the app launches.
    static var startedAtLogin: Bool {
        NSAppleEventManager.shared().currentAppleEvent?
            .paramDescriptor(forKeyword: AEKeyword(keyAEPropData))?.enumCodeValue
            == keyAELaunchedAsLogInItem
    }

    /// The app was started by the login, or with `--menu-only` as after an update, so no window
    /// should open. It is known only while the app launches.
    static var startedQuietly: Bool {
        startedAtLogin || CommandLine.arguments.contains("--menu-only")
    }

    /// The app was started with `--behind`, as after an update while the person works in another app: its
    /// window opens, and the other app keeps the keyboard.
    static var startedBehind: Bool { CommandLine.arguments.contains("--behind") }
    private static var isStarting = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        Self.isStarting = true
        defer { Self.isStarting = false }
        let quietly = Self.startedQuietly
        start(self)
        if !quietly { open?() }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        open?()
        return true
    }

    func applicationDockMenu(_ sender: NSApplication) -> NSMenu? {
        let menu = NSMenu()
        dockItems().forEach(menu.addItem)
        if leave != nil { menu.addItem(quitOptions()) }
        return menu
    }

    func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool { true }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        reply(to: .current)
    }

    func applicationWillTerminate(_ notification: Notification) { willEnd?() }

    /// Who asked macOS to end the app. Only the person's own Quit keeps the menu bar item: a
    /// logout, a restart, an update and a script end the app.
    enum QuitRequest: Equatable {
        case menu
        case event(sender: String?)

        var isPersonal: Bool { self == .menu || self == .event(sender: "com.apple.dock") }

        @MainActor static var current: QuitRequest {
            guard let event = NSAppleEventManager.shared().currentAppleEvent else { return .menu }
            let pid = event.attributeDescriptor(forKeyword: AEKeyword(keySenderPIDAttr))?.int32Value
            return .event(
                sender: pid.flatMap {
                    NSRunningApplication(processIdentifier: $0)?.bundleIdentifier
                })
        }
    }

    func reply(to request: QuitRequest) -> NSApplication.TerminateReply {
        guard let leave, !endsCompletely, request.isPersonal else { return .terminateNow }
        leave()
        Self.hideInDock()
        return .terminateCancel
    }

    @objc func quitCompletely() {
        endsCompletely = true
        NSApp.terminate(nil)
    }

    /// The Dock icon stands for an open window.
    static func showInDock() {
        NSApp.setActivationPolicy(.regular)
        if !(isStarting && startedBehind) { NSApp.activate() }
    }

    static func hideInDock() { NSApp.setActivationPolicy(.accessory) }

    /// The ways out, for the app's own menu and the context menu of the menu bar item. Without a
    /// window the plain Quit has nothing to close and is left out.
    func quitItems(windowIsOpen: Bool) -> [NSMenuItem] {
        let quit = NSMenuItem(
            title: words.quit, action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        guard leave != nil else { return [quit] }
        return (windowIsOpen ? [quit] : []) + [quitOptions()]
    }

    private func quitOptions() -> NSMenuItem {
        let menu = NSMenu(title: words.quitOptions)
        let item = menu.addItem(
            withTitle: words.quitCompletely, action: #selector(quitCompletely), keyEquivalent: "q")
        item.keyEquivalentModifierMask = [.command, .option]
        item.target = self
        let options = NSMenuItem(title: menu.title, action: nil, keyEquivalent: "")
        options.submenu = menu
        return options
    }
}
