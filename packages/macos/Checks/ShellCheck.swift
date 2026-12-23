import AppKit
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
        item.remove()

        let (button, panel, sheet, other) = (NSWindow(), NSPanel(), NSPanel(), NSWindow())
        panel.addChildWindow(sheet, ordered: .above)
        for inside in [button, panel, sheet] {
            expect(!StitchMenuSession.isOutside(inside, panel: panel, button: button), "inside")
        }
        expect(StitchMenuSession.isOutside(other, panel: panel, button: button), "outside")
        panel.removeChildWindow(sheet)
    }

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

    static func expect(_ passed: Bool, _ what: String) {
        guard !passed else { return }
        print("FAIL \(what)")
        exit(1)
    }
}
