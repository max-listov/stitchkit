import AppKit
import SwiftUI

/// An app that is hidden shows none of its windows, and the panel of its item in the menu bar all the same.
extension ShellCheck {
    static func hidden() {
        var isThere = false
        let panel = StitchMenuPanelController(layout: .init(width: 300)) {
            AnyView(
                Color.clear.frame(height: 160).onAppear { isThere = true }.onDisappear { isThere = false })
        }
        let usual = NSWindow(
            contentRect: .init(x: 200, y: 300, width: 120, height: 40), styleMask: [.borderless],
            backing: .buffered, defer: false)
        usual.isReleasedWhenClosed = false
        usual.stitchFollowViewer()
        // The screen that is there: beside no screen there is no hint and no popover.
        guard let screen = NSScreen.screens.first?.visibleFrame else { return expect(false, "a screen") }
        func open() {
            panel.show(
                anchor: .init(x: screen.midX, y: screen.maxY, width: 30, height: 24), visibleFrame: screen)
            settle()
        }

        open()
        usual.orderFrontRegardless()
        settle()
        expect(usual.isVisible, "a usual window beside it")
        NSApp.hide(nil)
        wait("an app that is hidden") { NSApp.isHidden }
        settle()
        // Without this the rest would say nothing.
        expect(!usual.isVisible, "macOS takes the other windows away")
        expect(panel.isShown && isThere, "the panel stays")
        expect(panel.window.screen != nil, "it is on the screen")

        if let view = panel.window.contentView {
            Pointer.held { pointer in
                pointer.move(by: 10)
                StitchHints.shared.enter(view, StitchHint(words: "In the panel"))
                wait("the hint in the panel") { StitchHints.shared.words == "In the panel" }
                expect(StitchHints.shared.panel?.isVisible == true, "a hint in it is seen")
                StitchHints.shared.leave(view)
            }
            let popover = StitchPopover { Color.clear.frame(width: 80, height: 40) }
            popover.behavior = .applicationDefined
            popover.show(of: view)
            settle()
            expect(popover.window?.isVisible == true, "a popover in it is seen")
            popover.close()
        }
        panel.close()
        settle()
        expect(!panel.isShown && !isThere, "the content goes with the panel")
        open()
        expect(panel.isShown && isThere, "a click on the item brings the panel")
        expect(NSApp.isHidden && !usual.isVisible, "and not the windows that the person hid")
        panel.close()
        usual.close()
        NSApp.unhideWithoutActivation()
        wait("the app is back") { !NSApp.isHidden }
    }
}
