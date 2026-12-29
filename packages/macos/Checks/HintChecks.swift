import AppKit
import SwiftUI

/// What stands beside a control under the pointer.
extension ShellCheck {
    private final class Picture: NSView, StitchHinting {
        var stitchHint: StitchHint? {
            StitchHint(
                words: "A picture", content: { NSView(frame: .init(x: 0, y: 0, width: 80, height: 60)) },
                delay: .milliseconds(20), isAbove: true)
        }
    }

    static func hints() {
        let screen = CGRect(x: 0, y: 0, width: 1000, height: 800)
        let size = CGSize(width: 100, height: 20)
        func frame(_ x: CGFloat, _ y: CGFloat, isAbove: Bool = false) -> CGRect {
            StitchHints.frame(
                of: size, around: .init(x: x, y: y, width: 40, height: 20), in: screen, isAbove: isAbove)
        }
        expect(frame(500, 400).midX == 520 && frame(500, 400).maxY == 395, "under the control")
        expect(frame(500, 400, isAbove: true).minY == 425, "above it")
        expect(frame(500, 4).minY == 29, "above it at the lower edge")
        expect(frame(500, 770, isAbove: true).maxY == 765, "under it at the upper edge")
        let atPlace = StitchHints.frame(
            of: size, around: .init(x: 500, y: 400, width: 40, height: 20), in: screen, isAbove: true,
            startsWithIt: true)
        expect(atPlace.minX == 500 && atPlace.minY == 425, "over a place, from its left edge")
        expect(frame(980, 400).maxX == 994 && frame(-10, 400).minX == 6, "inside the screen")
        expect(StitchHintBubble.split("Send (⌘⏎)") == ("Send", "⌘⏎"), "the keys stand apart")
        expect(StitchHintBubble.split("Lamp (left)") == ("Lamp (left)", nil), "other brackets stay")

        let window = NSWindow(
            contentRect: .init(x: 200, y: 300, width: 300, height: 200), styleMask: [.titled],
            backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        let button = NSButton(title: "Send", target: nil, action: nil)
        button.frame = .init(x: 20, y: 100, width: 80, height: 30)
        button.toolTip = "Send (⌘⏎)"
        let picture = Picture(frame: .init(x: 180, y: 100, width: 40, height: 30))
        [button, picture].forEach { window.contentView?.addSubview($0) }
        window.stitchFollowViewer()
        window.orderBack(nil)
        let hints = StitchHints.shared
        let root = window.contentView?.superview
        let owned = { root?.trackingAreas.filter { $0.owner === hints }.count ?? 0 }
        expect(owned() == 0, "nothing listens before attach")
        hints.attach(to: window)
        hints.attach(to: window)
        expect(owned() == 1, "a second call changes nothing")

        hints.point(at: NSPoint(x: 60, y: 115), in: window)
        expect(button.toolTip == nil && hints.panel == nil, "macOS stays silent, and nothing comes at once")
        wait("the words") { hints.words == "Send (⌘⏎)" }
        let place = window.convertToScreen(button.convert(button.bounds, to: nil))
        expect((hints.panel?.frame.maxY ?? .infinity) <= place.minY, "they stand under the button")
        hints.point(at: NSPoint(x: 200, y: 115), in: window)
        expect(button.toolTip == "Send (⌘⏎)" && hints.panel == nil, "the button has its words back")
        wait("the picture") { hints.words == "A picture" }
        expect(hints.panel?.frame.size == CGSize(width: 80, height: 60), "a view of the app's own")
        hints.point(at: NSPoint(x: 5, y: 5), in: window)
        expect(hints.panel == nil && hints.words == nil, "it goes with the pointer")
        hints.point(at: NSPoint(x: 60, y: 115), in: window)
        hints.detach(from: window)
        expect(button.toolTip == "Send (⌘⏎)", "a window that is left has its words back")
        expect(owned() == 0, "and nothing listens there")
        window.close()
    }

    /// A window with these views, and its hints. Nobody sees it.
    private static func hinted(_ views: [NSView], _ work: (NSWindow, StitchHints) -> Void) {
        let window = NSWindow(
            contentRect: .init(x: 200, y: 300, width: 400, height: 200), styleMask: [.titled],
            backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        views.forEach { window.contentView?.addSubview($0) }
        window.stitchFollowViewer()
        window.orderBack(nil)
        window.layoutIfNeeded()
        StitchHints.shared.attach(to: window)
        work(window, StitchHints.shared)
        StitchHints.shared.detach(from: window)
        window.close()
    }

    /// Where a place of a view is on the screen.
    private static func onScreen(_ place: NSRect, of view: NSView) -> NSRect {
        view.window?.convertToScreen(view.convert(place, to: nil)) ?? .zero
    }

    static func hintsOfParts() {
        let group = NSSegmentedControl(
            labels: ["All", "Only the lamps", "On", "Off"], trackingMode: .selectOne, target: nil, action: nil)
        group.frame = .init(x: 20, y: 100, width: 320, height: 28)
        for (part, width) in [50, 130, 60, 60].enumerated() { group.setWidth(CGFloat(width), forSegment: part) }
        let own = ["Everything", "The lamps (⌘L)", "What is on"]
        for (part, words) in own.enumerated() { group.setToolTip(words, forSegment: part) }
        func said() -> [String?] { (0..<4).map { group.toolTip(forSegment: $0) } }

        hinted([group]) { window, hints in
            @MainActor func point(at part: Int) {
                let frame = StitchHints.frame(of: part, in: group)
                hints.point(at: group.convert(NSPoint(x: frame.midX, y: frame.midY), to: nil), in: window)
            }
            let frames = (0..<4).map { StitchHints.frame(of: $0, in: group) }
            expect(frames[1].width > frames[0].width + 40, "each part has its own width: \(frames)")
            expect(
                zip(frames, frames.dropFirst()).allSatisfy { $0.midX < $1.minX && $0.maxX <= $1.minX + 2 },
                "one beside the other: \(frames)")

            for (part, words) in own.enumerated() {
                point(at: part)
                expect(hints.words == nil, "nothing of the part before stays at part \(part)")
                var left: [String?] = own + [nil]
                left[part] = nil
                expect(said() == left, "macOS stays silent about part \(part) alone: \(said())")
                wait("the words of part \(part)") { hints.words != nil }
                expect(hints.words == words, "its own, and not those beside it: \(hints.words ?? "none")")
                let (panel, place) = (hints.panel?.frame ?? .zero, onScreen(frames[part], of: group))
                expect(abs(panel.midX - place.midX) < 2 && panel.maxY <= place.minY, "under it: \(panel), \(place)")
            }
            let shown = hints.panel
            point(at: 2)
            expect(shown != nil && hints.panel === shown, "the same part again changes nothing")

            point(at: 3)
            expect(hints.panel == nil && said() == own + [nil], "a part without words has the others give theirs back")
            settle()
            expect(hints.words == nil, "and says nothing")
            group.toolTip = "What is shown"
            point(at: 0)
            point(at: 3)
            wait("the words of the whole control") { hints.words == "What is shown" }
            expect(said()[0] == own[0], "where a part has none")
            hints.point(at: NSPoint(x: 5, y: 5), in: window)
            expect(said() == own + [nil] && group.toolTip == "What is shown", "all have theirs back: \(said())")

            point(at: 2)
            group.segmentCount = 2
            hints.point(at: NSPoint(x: 5, y: 5), in: window)
            expect(group.toolTip(forSegment: 1) == own[1], "a part that is gone takes its words with it")
            point(at: 1)
            group.setToolTip("Every lamp", forSegment: 1)
            hints.point(at: NSPoint(x: 5, y: 5), in: window)
            expect(group.toolTip(forSegment: 1) == "Every lamp", "words that the app gave meanwhile stay")
        }
    }

    static func hintsAtPlaces() {
        let text = NSView(frame: .init(x: 20, y: 60, width: 300, height: 100))
        hinted([text]) { window, hints in
            let word = NSRect(x: 120, y: 40, width: 30, height: 14)
            @MainActor func content(_ width: CGFloat) -> NSView {
                NSView(frame: .init(x: 0, y: 0, width: width, height: 20))
            }
            hints.enter(
                text, StitchHint(words: "A number", content: { content(90) }, isAbove: true, room: word))
            wait("what is told of the word") { hints.words == "A number" }
            var (panel, place) = (hints.panel?.frame ?? .zero, onScreen(word, of: text))
            expect(panel.minX == place.minX && panel.minY == place.maxY + 5, "over the word: \(panel), \(place)")

            // The window hears the pointer too, and the view has no words that macOS could say.
            hints.point(at: text.convert(NSPoint(x: word.midX, y: word.midY), to: nil), in: window)
            expect(hints.words == "A number", "it stays while the pointer is in the view")

            let next = NSRect(x: 160, y: 40, width: 50, height: 14)
            hints.enter(text, StitchHint(words: "A lamp", isAbove: true, room: next))
            expect(hints.panel == nil, "the word before is not told any longer")
            wait("the next word of the same view") { hints.words == "A lamp" }
            (panel, place) = (hints.panel?.frame ?? .zero, onScreen(next, of: text))
            expect(panel.minX == place.minX, "it starts with that word: \(panel), \(place)")

            hints.enter(text, StitchHint(words: "Unknown", content: { nil }, isAbove: true, room: word))
            settle()
            expect(hints.panel == nil && hints.words == nil, "nothing is told of a word that nobody knows")

            hints.enter(text, StitchHint(words: "A text"))
            wait("the view as a whole") { hints.words == "A text" }
            (panel, place) = (hints.panel?.frame ?? .zero, onScreen(text.bounds, of: text))
            expect(abs(panel.midX - place.midX) < 1, "in the middle without a place: \(panel), \(place)")
            hints.leave(text)
            expect(hints.panel == nil, "and it goes")
        }
    }

    /// Where the words come from. Nothing draws the view again when they change.
    private final class Told { var words = "On the desk" }

    static func hintsOfSwiftUI() {
        func area(in view: NSView) -> StitchHintArea.Area? {
            (view as? StitchHintArea.Area) ?? view.subviews.lazy.compactMap { area(in: $0) }.first
        }
        func mountInPanel<V: View>(_ rootView: V) -> (NSPanel, NSHostingView<V>) {
            let host = NSHostingView(rootView: rootView)
            host.frame = .init(x: 0, y: 0, width: 120, height: 40)
            let panel = NSPanel(
                contentRect: .init(x: 200, y: 300, width: 120, height: 40), styleMask: [.borderless],
                backing: .buffered, defer: false)
            panel.isReleasedWhenClosed = false
            panel.contentView = host
            panel.stitchFollowViewer()
            panel.orderBack(nil)
            panel.layoutIfNeeded()
            return (panel, host)
        }

        // Empty, nil, and unhovered hints must mount zero NSView / NSTrackingArea instances.
        let absent: String? = nil
        let (emptyPanel, emptyHost) = mountInPanel(
            Text("Empty").frame(width: 80, height: 20).stitchHint(""))
        let (nilPanel, nilHost) = mountInPanel(
            Text("Nil").frame(width: 80, height: 20).stitchHint(absent))
        let told = Told()
        let (idlePanel, idleHost) = mountInPanel(
            Text("Lamp").frame(width: 80, height: 20).stitchHint(told.words))
        settle()
        expect(area(in: emptyHost) == nil, "empty hint mounts no NSView")
        expect(area(in: nilHost) == nil, "nil hint mounts no NSView")
        expect(area(in: idleHost) == nil, "unhovered hint mounts no NSView at rest")
        emptyPanel.close()
        nilPanel.close()
        idlePanel.close()

        // Hover-mounted anchor shows on window attachment without an NSTrackingArea and leaves on unmount.
        told.words = "On hover"
        let (hoverPanel, hoverHost) = mountInPanel(
            Text("Lamp").frame(width: 80, height: 20)
                .background(StitchHintArea(words: { told.words }, enterOnWindow: true)))
        var hoverFound: StitchHintArea.Area?
        wait("the hover anchor") {
            hoverFound = area(in: hoverHost)
            return hoverFound != nil
        }
        expect(hoverFound?.trackingAreas.isEmpty == true, "hover anchor allocates no NSTrackingArea")
        wait("the hover words") { StitchHints.shared.words == "On hover" }
        hoverFound?.removeFromSuperview()
        expect(StitchHints.shared.words == nil, "removing hover anchor clears the hint")
        hoverPanel.close()

        // Direct StitchHintArea reads updated words lazily and suppresses empty words.
        let (panel, host) = mountInPanel(
            Text("Lamp").frame(width: 80, height: 20)
                .background(StitchHintArea(words: { told.words })))
        var found: StitchHintArea.Area?
        wait("the view of the words") {
            found = area(in: host)
            return found != nil
        }
        let event = NSEvent.enterExitEvent(
            with: .mouseEntered, location: .zero, modifierFlags: [], timestamp: 0,
            windowNumber: panel.windowNumber, context: nil, eventNumber: 0, trackingNumber: 0, userData: nil)
        guard let found, let event else { return expect(false, "the pointer over it") }
        Pointer.held { pointer in
            told.words = "In the kitchen"
            pointer.move(by: 10)
            found.mouseEntered(with: event)
            wait("the words") { StitchHints.shared.words != nil }
            expect(StitchHints.shared.words == "In the kitchen", "\(StitchHints.shared.words ?? "none")")
            StitchHints.shared.leave(found)
            told.words = ""
            pointer.move(by: 10)
            found.mouseEntered(with: event)
            settle()
            expect(StitchHints.shared.words == nil, "no words, no hint")
        }
        panel.close()
    }
}
