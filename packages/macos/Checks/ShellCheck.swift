import AppKit
import ServiceManagement
import SwiftUI

/// Runs the parts that need AppKit, on a Mac with a signed-in person. It puts an item into the menu
/// bar and shows a panel for a moment.
@main @MainActor
enum ShellCheck {
    static func main() {
        NSApplication.shared.setActivationPolicy(.accessory)
        layout()
        panel()
        session()
        quitting()
        waysOut()
        loginItem()
        hover()
        start()
        print("ok")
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
        // The press of VoiceOver and of a script. The item needs a moment to get its place.
        settle()
        for open in [true, false, true] {
            expect(item.button?.accessibilityPerformPress() == true, "takes a press without a mouse")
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
        let app = StitchApp { app in app.open = { expect(false, "the window stays closed") } }
        app.applicationDidFinishLaunching(.init(name: NSApplication.didFinishLaunchingNotification))
    }

    static func waysOut() {
        let app = StitchApp { _ in }
        expect(app.quitItems(windowIsOpen: false).map(\.action) == [#selector(NSApplication.terminate)], "one Quit")
        app.leave = {}
        app.words.quitCompletely = "Ganz beenden"
        expect(app.quitItems(windowIsOpen: false).count == 1, "nothing to close without a window")
        expect(app.quitItems(windowIsOpen: true).count == 2, "both ways out")
        let options = app.quitItems(windowIsOpen: false)[0].submenu?.items.map(\.title)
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

    static func expect(_ passed: Bool, _ what: String) {
        guard !passed else { return }
        print("FAIL \(what)")
        exit(1)
    }
}
