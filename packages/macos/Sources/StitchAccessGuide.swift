import AppKit

/// Stays with the person in System Settings: a bar over the end of the list says what to do there, follows
/// their window and is seen only while they are in front. It ends when the app is allowed, when the person
/// goes back or closes System Settings, and after a quarter of an hour.
@MainActor
final class StitchAccessGuide {
    private let kind: StitchAccess.Kind
    private let why: String?
    private let system: StitchAccess.System
    private(set) var panel: NSPanel?
    private(set) var words = ""
    private var isGiven = false
    private var isChecking = false
    private var ending: Ending?
    private enum Ending { case back, replaced }

    init(_ kind: StitchAccess.Kind, why: String?, system: StitchAccess.System) {
        (self.kind, self.why, self.system) = (kind, why, system)
    }

    /// Whether the app is allowed now.
    func run() async -> Bool {
        let clock = SuspendingClock()
        let window = NSApp.keyWindow
        let began = clock.now
        var (seen, given): (SuspendingClock.Instant?, SuspendingClock.Instant?)
        defer { hide() }
        say(kind == .accessibility ? StitchAccess.words.drag : turnOn)
        system.open(kind)
        while ending == nil {
            check()
            if isGiven, given == nil {
                given = clock.now
                // macOS offers to open the app again in a sheet of System Settings, so they stay.
                guard kind == .screen else { break }
                say(StitchAccess.words.restart)
            }
            if let given, given.duration(to: clock.now) > system.restartStays { return true }
            let settings = system.settings()
            if settings != nil { seen = clock.now }
            // They take a while to open, and between two pages they can be without a window.
            let isGone =
                seen.map { $0.duration(to: clock.now) > .seconds(2) }
                ?? (began.duration(to: clock.now) > .seconds(20))
            if isGone || began.duration(to: clock.now) > .seconds(900) { return isGiven }
            place(settings)
            try? await Task.sleep(for: .milliseconds(150), clock: clock)
        }
        guard ending != .replaced else { return isGiven }
        hide()
        system.quit()
        if let window, window.isVisible {
            window.stitchArrive(.person, isNew: false)
            StitchApp.comeForward()
        }
        return isGiven
    }

    /// Another one takes its place, and System Settings with it.
    func end() {
        ending = .replaced
        hide()
    }

    private var turnOn: String {
        if kind == .screen, #available(macOS 15, *) { return StitchAccess.words.turnOnFirst }
        return StitchAccess.words.turnOn
    }

    /// The answer about the screen can take seconds, and nothing waits for it.
    private func check() {
        guard !isGiven, !isChecking else { return }
        isChecking = true
        Task {
            isGiven = await system.isGiven(kind)
            isChecking = false
        }
    }

    private func say(_ words: String) {
        self.words = words
        panel?.orderOut(nil)
        let bar = StitchAccessBar(
            words, why: why, app: kind == .accessibility && !isGiven ? Bundle.main.bundleURL : nil,
            back: (StitchAccess.words.back, { [weak self] in self?.ending = .back }))
        let panel = NSPanel(
            contentRect: bar.frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered,
            defer: false)
        panel.isReleasedWhenClosed = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.hidesOnDeactivate = false
        // It stands with System Settings, also when the app that asks is hidden, and leaves its windows there.
        panel.canHide = false
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.contentView = bar
        panel.stitchFollowViewer()
        self.panel = panel
    }

    private func place(_ settings: StitchSettingsWindow?) {
        guard let panel else { return }
        guard let settings, settings.isFront else { return panel.orderOut(nil) }
        let middle = CGPoint(x: settings.frame.midX, y: settings.frame.midY)
        let screen = NSScreen.screens.first { $0.frame.contains(middle) } ?? NSScreen.main
        guard let screen else { return }
        let width = Self.width(in: settings.frame)
        let height = (panel.contentView as? StitchAccessBar)?.height(for: width) ?? panel.frame.height
        let frame = Self.frame(height, in: settings.frame, visible: screen.visibleFrame)
        if frame != panel.frame { panel.setFrame(frame, display: true) }
        if !panel.isVisible { panel.orderFrontRegardless() }
    }

    private func hide() {
        panel?.orderOut(nil)
        panel = nil
    }

    /// Beside the sidebar of System Settings.
    nonisolated static func width(in settings: CGRect) -> CGFloat {
        min(max(settings.width - 210, 420), 640)
    }

    /// Over the end of the list, and at the lower edge of the screen when the window goes on below it.
    nonisolated static func frame(
        _ height: CGFloat, in settings: CGRect, visible: CGRect
    ) -> CGRect {
        let y = min(max(settings.minY, visible.minY) + 14, visible.maxY - height)
        return CGRect(x: settings.minX + 200, y: y, width: width(in: settings), height: height)
    }
}

/// The window of System Settings, as anybody can see it: macOS tells its place without any permission.
@MainActor
struct StitchSettingsWindow {
    /// In the coordinates of `NSWindow`.
    var frame: CGRect
    /// System Settings are the active app.
    var isFront: Bool

    private static var app: NSRunningApplication? {
        NSRunningApplication.runningApplications(
            withBundleIdentifier: "com.apple.systempreferences"
        ).first
    }

    static func find() -> StitchSettingsWindow? {
        guard let app, let main = NSScreen.screens.first else { return nil }
        let all =
            CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
            as? [[CFString: Any]] ?? []
        let frames = all.compactMap { window -> CGRect? in
            guard window[kCGWindowOwnerPID] as? Int == Int(app.processIdentifier),
                window[kCGWindowLayer] as? Int == 0, let bounds = window[kCGWindowBounds] as? NSDictionary
            else { return nil }
            return CGRect(dictionaryRepresentation: bounds)
        }
        guard let found = largest(frames) else { return nil }
        // The list counts from the top of the main screen.
        let frame = CGRect(
            x: found.minX, y: main.frame.height - found.maxY, width: found.width, height: found.height)
        return StitchSettingsWindow(
            frame: frame,
            isFront: NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier)
    }

    /// A sheet is a window of its own and stands before the one that is meant.
    nonisolated static func largest(_ frames: [CGRect]) -> CGRect? {
        frames.filter { $0.width >= 200 && $0.height >= 200 }
            .max { $0.width * $0.height < $1.width * $1.height }
    }

    /// An app that is not the active one itself can bring another to the front only this way.
    static func open(_ pane: String) {
        let address = "x-apple.systempreferences:com.apple.preference.security?\(pane)"
        guard let url = URL(string: address) else { return }
        let how = NSWorkspace.OpenConfiguration()
        how.activates = true
        NSWorkspace.shared.open(url, configuration: how, completionHandler: nil)
    }

    static func quit() { app?.terminate() }
}
