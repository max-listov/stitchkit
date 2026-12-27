import AppKit
import SwiftUI

/// Who looks at the windows: a person, nobody, a camera. A person may work at this Mac, so what only a person
/// gets is asked of a window that is never shown.
extension ShellCheck {
    /// Says how it would come to the screen, and stays away.
    private final class Told: NSWindow {
        var ways: [String] = []
        override func makeKeyAndOrderFront(_ sender: Any?) { ways.append("front with the keyboard") }
        override func orderFrontRegardless() { ways.append("front") }
        override func orderBack(_ sender: Any?) { ways.append("back") }
    }

    /// Runs `work` as if for `viewer`, and puts the one of this run back.
    private static func seen(by viewer: StitchViewer, _ work: () -> Void) {
        let usual = StitchApp.viewer
        StitchApp.viewer = viewer
        work()
        StitchApp.viewer = usual
    }

    static func viewers() {
        let (usual, told) = (StitchApp.viewer, NSApp.activationPolicy())
        func ways(_ arrival: StitchArrival, isNew: Bool = true) -> [String] {
            let window = Told(
                contentRect: .init(x: 0, y: 0, width: 100, height: 60), styleMask: [.titled],
                backing: .buffered, defer: true)
            window.isReleasedWhenClosed = false
            window.stitchArrive(arrival, isNew: isNew)
            let look = window.alphaValue == 0 ? "transparent" : window.alphaValue == 1 ? "whole" : "halfway"
            let mouse = window.ignoresMouseEvents ? "lets clicks through" : "takes clicks"
            return window.ways + [look, mouse]
        }
        seen(by: .person) {
            expect(ways(.person) == ["front with the keyboard", "whole", "takes clicks"], "\(ways(.person))")
            expect(ways(.front) == ["front", "whole", "takes clicks"], "\(ways(.front))")
            expect(ways(.behind) == ["back", "whole", "takes clicks"], "\(ways(.behind))")
            expect(ways(.behind, isNew: false) == ["whole", "takes clicks"], "an open one stays where it is")
        }
        seen(by: .nobody) {
            for arrival in [StitchArrival.person, .front] {
                expect(
                    ways(arrival) == ["front", "transparent", "lets clicks through"],
                    "a check, \(arrival): \(ways(arrival))")
            }
            expect(ways(.behind) == ["back", "transparent", "lets clicks through"], "\(ways(.behind))")
        }
        seen(by: .camera) {
            for arrival in [StitchArrival.person, .front, .behind] {
                expect(
                    ways(arrival) == ["back", "whole", "takes clicks"],
                    "a picture, \(arrival): \(ways(arrival))")
                expect(
                    ways(arrival, isNew: false) == ["whole", "takes clicks"],
                    "whoever takes the picture has placed it, \(arrival): \(ways(arrival, isNew: false))")
            }
        }
        expect(StitchViewer.allCases.filter(\.isPerson) == [.person], "only a person has the Dock and the keyboard")
        expect(StitchApp.viewer == usual && NSApp.activationPolicy() == told, "the run goes on as before")
    }

    /// Real windows, drawn whole. They stand beyond the edge of every screen, and only within one turn of the
    /// main thread, so a person at this Mac sees nothing of them.
    static func camera() {
        let away = NSPoint(x: -30_000, y: -30_000)
        let wasActive = NSApp.isActive
        let front = NSWorkspace.shared.frontmostApplication?.processIdentifier
        seen(by: .camera) {
            expect(NSApp.activationPolicy() == .accessory, "no Dock icon from the start")
            // Without a title: AppKit brings the title of a window back to a screen.
            let main = StitchWindow(.init(size: .init(width: 300, height: 200), style: .borderless)) {
                .stitchHosted(Color.red)
            }
            let window = main.prepare()
            window.setFrameOrigin(away)
            guard window.screen == nil else { return expect(false, "a place that no screen has") }
            main.show()
            expect(window.isVisible && window.alphaValue == 1, "drawn whole: \(window.alphaValue)")
            expect(window.frame.origin == away, "where whoever takes the picture has put it: \(window.frame)")
            expect(NSApp.isActive == wasActive, "without the keyboard")
            expect(StitchApp.hasDockIcon && NSApp.activationPolicy() == .accessory, "and without a Dock icon")
            let stands = window.stitchStands
            expect(stands != .front, "it does not come before the others: \(stands)")
            main.close()
            expect(!StitchApp.hasDockIcon && !window.isVisible, "closed as any other")

            let panel = StitchMenuPanelController(layout: .init(width: 200, fadeIn: 5)) {
                AnyView(Color.red.frame(height: 80))
            }
            panel.show(
                anchor: .init(x: away.x, y: away.y, width: 30, height: 24),
                visibleFrame: .init(x: away.x - 700, y: away.y - 900, width: 1400, height: 900))
            expect(panel.window.screen == nil, "the panel is beyond the screens too: \(panel.window.frame)")
            expect(panel.window.alphaValue == 1, "a picture has no window halfway: \(panel.window.alphaValue)")
            expect(!panel.window.isKeyWindow, "a panel leaves the keyboard as well")
            panel.close()
        }
        settle()
        expect(
            NSWorkspace.shared.frontmostApplication?.processIdentifier == front, "and nobody is disturbed")
    }
}
