import AppKit
import ServiceManagement
import SwiftUI

/// Runs the parts that need AppKit, on a Mac with a signed-in person, who sees no window and no Dock icon
/// of it. An item without a picture stands in the menu bar for a moment.
@main @MainActor
enum ShellCheck: StitchChecks {
    /// For a Mac where nobody works: the windows are seen, so it can also be asked which one stands before
    /// the others, and the Dock icon is the real one.
    static let isOnScreen = CommandLine.arguments.contains("--on-screen")

    static func main() {
        NSApplication.shared.setActivationPolicy(.accessory)
        if !isOnScreen { StitchApp.viewer = .nobody }
        // The person at this Mac may press a button of the mouse at any moment, and no hint opens then.
        StitchHand.shared.isPressed = { false }
        // A second run of the same program: how it was started cannot change while it runs.
        if StitchApp.startedBehind { group("behind", behind) } else { everything() }
        finish()
    }

    static func everything() {
        group("layout", layout)
        group("panel", panel)
        group("session", session)
        group("hidden", hidden)
        group("quitting", quitting)
        group("ways out", waysOut)
        group("login item", loginItem)
        group("hover", hover)
        group("hand", hand)
        group("hand of hints", handOfHints)
        group("press of hints", pressOfHints)
        group("placement", placement)
        group("popover at the edges", popoverAtEdges)
        group("popover of a window that moves", popoverMoves)
        group("popover on the screens", popoverOnScreens)
        group("popover that grows", popoverGrows)
        group("popover larger than the screen", popoverTooLarge)
        group("popover and its ground", popoverGround)
        group("popover and its place", popoverLosesPlace)
        windows()
        data()
        group("phones", phones)
        group("start", start)
    }

    static func layout() {
        let screen = CGRect(x: 0, y: 0, width: 1512, height: 944)
        let anchor = CGRect(x: 1100, y: 944, width: 30, height: 24)
        let layout = StitchMenuPanelLayout(width: 340)
        let small = layout.frame(contentHeight: 160.2, anchor: anchor, visibleFrame: screen)
        expect(small.midX == anchor.midX && small.maxY == 939 && small.height == 161, "under the item")
        let edge = CGRect(x: 1490, y: 944, width: 30, height: 24)
        let atEdge = layout.frame(contentHeight: 160, anchor: edge, visibleFrame: screen)
        expect(atEdge.maxX == 1504, "inside the screen")
        let tall = layout.frame(contentHeight: 5_000, anchor: anchor, visibleFrame: screen)
        expect(tall.maxY == 939 && tall.minY >= 16 && tall.height == 811, "tall content is capped")
    }

    static func panel() {
        var shown = 0
        let layout = StitchMenuPanelLayout(width: 300)
        let screen = CGRect(x: 0, y: 0, width: 1512, height: 944)
        let anchor = CGRect(x: 600, y: 944, width: 30, height: 24)
        let small = StitchMenuPanelController(layout: layout) {
            AnyView(Color.clear.frame(height: 160).onAppear { shown += 1 })
        }
        expect(!small.isShown && shown == 0, "the content does not exist before the panel is shown")
        small.show(anchor: anchor, visibleFrame: screen)
        expect(small.window.frame.size == CGSize(width: 300, height: 160), "the size of the content")
        expect(!small.window.isOpaque && small.window.backgroundColor == .clear, "no look of its own")
        expect(small.window.canBecomeKey && !small.window.canBecomeMain, "takes the keyboard only")
        expect(small.window.styleMask.contains(.nonactivatingPanel), "does not activate the app")
        expect(small.window.allowsToolTipsWhenApplicationIsInactive, "its buttons show their tips")
        small.close()
        expect(!small.isShown, "closes")

        let tall = StitchMenuPanelController(layout: layout) {
            AnyView(
                VStack(spacing: 0) {
                    Color.clear.frame(height: 40)
                    ScrollView { Color.clear.frame(height: 3_000) }
                })
        }
        // The same panel on a large screen, on a small one and back: AppKit may stretch the window
        // a moment after it is shown, so the height is read again then.
        for height in [944.0, 496, 944] {
            let screen = CGRect(x: 0, y: 944 - height, width: 1512, height: height)
            let cap = layout.maxHeight(anchor: anchor, visibleFrame: screen)
            tall.show(anchor: anchor, visibleFrame: screen)
            expect(tall.window.frame.height == cap, "scrolls at \(cap), not \(tall.window.frame.height)")
            RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.3))
            expect(tall.window.frame.height == cap, "stays at \(cap), not \(tall.window.frame.height)")
            tall.close()
        }
    }

    static func session() {
        let clicks = StitchContextClickView.handles
        expect(clicks(.rightMouseDown, []) && clicks(.leftMouseDown, .control), "opens the menu")
        expect(!clicks(.leftMouseDown, []) && !clicks(.leftMouseDown, .command), "leaves the others")

        let item = StitchMenuBarItem(name: "StitchKit Check", panel: .init(width: 300)) {
            Color.clear.frame(height: 100)
        }
        expect(item.button?.toolTip == "StitchKit Check", "the name is the first tool tip")
        item.toolTip = "StitchKit Check — ready"
        expect(item.button?.toolTip == "StitchKit Check — ready", "a new tool tip")
        item.dismiss()
        expect(!item.isOpen, "dismissing a closed panel leaves it closed")
        // What a press of VoiceOver or of a script ends in. The item needs a moment to get its place.
        settle()
        for open in [true, false, true] {
            item.button?.performClick(nil)
            settle()
            expect(item.isOpen == open, "a press \(open ? "opens" : "closes") the panel")
        }
        item.dismiss()
        settle()
        expect(!item.isOpen, "an action of the app closes a panel that was opened so")
        item.remove()

        let (button, panel, sheet, other) = (NSWindow(), NSPanel(), NSPanel(), NSWindow())
        panel.addChildWindow(sheet, ordered: .above)
        for inside in [button, panel, sheet] {
            expect(!StitchMenuSession.isOutside(inside, panel: panel, button: button), "inside")
        }
        expect(StitchMenuSession.isOutside(other, panel: panel, button: button), "outside")
        panel.removeChildWindow(sheet)
    }

    /// The colours are ones that no system control has.
    static func hover() {
        let colors = StitchHoverColors(over: .red, pressed: .blue)
        func middle(_ view: some View, shown: Bool) -> NSColor? {
            let renderer = ImageRenderer(
                content: view.frame(width: 20, height: 20).environment(\.stitchHoverShown, shown))
            guard let image = renderer.cgImage else { return nil }
            return NSBitmapImageRep(cgImage: image).colorAt(x: image.width / 2, y: image.height / 2)
        }
        func isRed(_ color: NSColor?) -> Bool {
            guard let color, color.alphaComponent > 0.9 else { return false }
            return color.redComponent > 0.7 && color.blueComponent < 0.5
        }
        func isBlue(_ color: NSColor?) -> Bool {
            guard let color, color.alphaComponent > 0.9 else { return false }
            return color.blueComponent > 0.7 && color.redComponent < 0.5
        }
        func isClear(_ color: NSColor?) -> Bool { (color?.alphaComponent ?? 1) < 0.1 }
        let label = Color.clear.frame(width: 20, height: 20)
        let button = Button {} label: { label }
            .buttonStyle(StitchHoverButtonStyle(shape: Capsule(), colors: colors))
        expect(isClear(middle(button, shown: false)), "a button at rest has no light")
        expect(isRed(middle(button, shown: true)), "a button under the pointer lights up")
        expect(isClear(middle(button.disabled(true), shown: true)), "a disabled one does not")
        let held = label.stitchHover(Circle(), colors: colors, pressed: true)
        expect(isBlue(middle(held, shown: true)), "a control that is held has its own colour")
        let bare = Color.clear.frame(width: 4, height: 4)
            .stitchHover(Rectangle(), colors: colors, reach: .init(width: 6, height: 6))
        expect(isRed(middle(bare, shown: true)), "the light of a bare icon lies behind it")
    }

    /// Whether this program took the keyboard. Another app may come to the front while a check runs: people and
    /// other checks work at the same Mac.
    static var isInFront: Bool { NSWorkspace.shared.frontmostApplication == .current }

    static func settle() { RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.3)) }

    static func quitting() {
        let app = StitchApp { _ in }
        expect(app.reply(to: .menu) == .terminateNow, "without a window Quit ends the app")
        var left = 0
        app.leave = { left += 1 }
        expect(app.reply(to: .menu) == .terminateCancel && left == 1, "Quit closes the window")
        expect(
            app.reply(to: .event(sender: "com.apple.dock")) == .terminateCancel, "so does the Dock")
        expect(app.reply(to: .event(sender: "com.apple.loginwindow")) == .terminateNow, "a logout ends")
        expect(app.reply(to: .event(sender: nil)) == .terminateNow, "a script ends")
        expect(left == 2, "the window is closed only for the person")
    }

    /// This program was started with the argument, and not by the login.
    static func start() {
        expect(StitchApp.startedQuietly && !StitchApp.startedAtLogin, "started without a window")
        let app = StitchApp { app in app.open = { _ in expect(false, "the window stays closed") } }
        app.applicationDidFinishLaunching(.init(name: NSApplication.didFinishLaunchingNotification))
        var arrivals = [StitchArrival]()
        app.open = { arrivals.append($0) }
        _ = app.applicationShouldHandleReopen(.shared, hasVisibleWindows: false)
        expect(arrivals == [.person], "a click on the Dock icon is the person")
    }

    /// The window can open later than the start, and still leaves the keyboard where it is.
    static func behind() {
        var arrivals = [StitchArrival]()
        let app = StitchApp { app in app.open = { arrivals.append($0) } }
        app.applicationDidFinishLaunching(.init(name: NSApplication.didFinishLaunchingNotification))
        expect(arrivals == [.behind], "nobody asked for it: \(arrivals)")
        settle()
        let window = StitchWindow(.init(size: .init(width: 300, height: 200))) {
            .stitchHosted(Text("later"))
        }
        arrivals.forEach { window.show(as: $0) }
        settle()
        expect(window.window?.isVisible == true, "the window is there")
        expect(!isInFront, "and nobody is disturbed")
        window.close()
    }

    static func waysOut() {
        let app = StitchApp { _ in }
        expect(app.quitItems(windowIsOpen: false).map(\.action) == [#selector(NSApplication.terminate)], "one Quit")
        app.leave = {}
        app.words.quitCompletely = "Ganz beenden"
        expect(app.quitItems(windowIsOpen: false).count == 1, "nothing to close without a window")
        expect(app.quitItems(windowIsOpen: true).count == 2, "both ways out")
        let options = app.quitItems(windowIsOpen: false).first?.submenu?.items.map(\.title)
        expect(options == ["Ganz beenden"], "the app's own words")
    }

    static func loginItem() {
        let name = "com.stitchkit.check.login-item"
        let defaults = UserDefaults(suiteName: name)!
        defaults.removePersistentDomain(forName: name)
        defer { defaults.removePersistentDomain(forName: name) }

        struct Refused: Error {}
        var (status, calls, refuses) = (SMAppService.Status.notFound, [String](), false)
        var relaunchDisabled = 0
        func item(at path: String) -> StitchLoginItem {
            StitchLoginItem(
                system: .init(
                    status: { status },
                    register: {
                        calls.append("on")
                        if refuses { throw Refused() }
                        status = .enabled
                    },
                    unregister: {
                        calls.append("off")
                        status = .notRegistered
                    },
                    disableRelaunch: { relaunchDisabled += 1 },
                    bundle: URL(filePath: path), defaults: defaults))
        }
        let installed = "/Applications/StitchKit Check.app"

        let build = item(at: "/tmp/checkout/build/StitchKit Check.app")
        build.startQuietly()
        expect(build.state == .notInstalled && calls.isEmpty, "a build in a checkout stays out")
        expect((try? build.set(true)) == nil && calls.isEmpty, "and says so to the person")
        expect(!StitchLoginItem.isInstalled(URL(filePath: "/ApplicationsOld/A.app")), "another folder")
        let own = FileManager.default.homeDirectoryForCurrentUser.path + "/Applications/A.app"
        expect(StitchLoginItem.isInstalled(URL(filePath: own)), "the person's own Applications")

        refuses = true
        item(at: installed).startQuietly()
        expect(calls == ["on"] && status == .notFound, "a refusal of macOS is not a decision")
        (refuses, calls) = (false, [])
        relaunchDisabled = 0
        let first = item(at: installed)
        expect(relaunchDisabled == 0 && calls.isEmpty, "nothing changes for an app that does not ask")
        first.startQuietly()
        expect(relaunchDisabled == 1, "macOS does not bring the window back")
        expect(first.state == .on && calls == ["on"], "on at the first start")
        try? first.set(false)
        expect(first.state == .off && calls == ["on", "off"], "the person turns it off")
        let updated = item(at: installed)
        updated.startQuietly()
        expect(updated.state == .off && calls == ["on", "off"], "an update leaves it off")
        try? updated.set(true)
        expect(updated.state == .on, "the person turns it on again")

        defaults.removePersistentDomain(forName: name)
        (status, calls) = (.notRegistered, [])
        item(at: installed).startQuietly()
        expect(calls == ["on"], "on at the first start of an app that macOS knows by its service")

        (status, calls) = (.requiresApproval, [])
        updated.refresh()
        expect(updated.state == .needsApproval, "forbidden in System Settings")
        updated.startQuietly()
        expect(calls.isEmpty, "which a start does not touch")
    }
}
