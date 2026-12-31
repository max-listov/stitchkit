import AppKit
import SwiftUI

/// Where a popover stands, against the real one of AppKit.
extension ShellCheck {
    @Observable final class Growing {
        var size: CGSize
        init(_ width: CGFloat, _ height: CGFloat) { size = CGSize(width: width, height: height) }
    }
    private struct Card: View {
        let growing: Growing
        var body: some View { Color.gray.frame(width: growing.size.width, height: growing.size.height) }
    }
    /// Shorter than `settle`: there are many of them, and none is animated.
    private static func rest() { RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.05)) }
    private final class Flipped: NSView { override var isFlipped: Bool { true } }

    static func placement() {
        let room = CGRect(x: 0, y: 80, width: 1000, height: 720)
        func edge(
            _ width: CGFloat, _ height: CGFloat, at place: CGRect, wanted: CGRectEdge = .minYEdge,
            turns: Bool = true
        ) -> CGRectEdge {
            StitchPlacement.edge(
                for: .init(width: width, height: height), around: place, in: room, wanted: wanted, turns: turns)
        }
        let middle = CGRect(x: 480, y: 430, width: 40, height: 20)
        expect(edge(200, 300, at: middle) == .minYEdge, "under it, as wanted")
        expect(edge(200, 300, at: middle, wanted: .maxYEdge) == .maxYEdge, "over it, as wanted")
        let low = CGRect(x: 480, y: 100, width: 40, height: 20)
        expect(edge(200, 300, at: low) == .maxYEdge, "over it where there is no room under it")
        expect(edge(200, 600, at: middle) == .maxXEdge, "beside it where neither has room")
        expect(edge(200, 600, at: middle, turns: false) == .minYEdge, "a hint does not turn")
        expect(edge(900, 700, at: low) == .maxYEdge, "the side that shows most where none shows all")
        let right = CGRect(x: 960, y: 430, width: 40, height: 20)
        expect(edge(200, 100, at: right, wanted: .maxXEdge) == .minXEdge, "to the left at the right edge")
        expect(StitchPlacement.slide(990, length: 200, from: 0, to: 1000) == 800, "moved in from the end")
        expect(StitchPlacement.slide(-40, length: 200, from: 0, to: 1000) == 0, "moved in from the start")
        expect(StitchPlacement.slide(300, length: 2000, from: 0, to: 1000) == 0, "too long begins with the room")
        let limit = StitchPlacement.limit(at: .minYEdge, of: low, in: room)
        expect(limit == CGSize(width: 1000, height: 20), "the room under it ends at the Dock: \(limit)")
        let under = StitchPopoverRoom(around: low, visible: room, wanted: .minYEdge, rim: 13)
        let most = under.limit(for: .init(width: 3000, height: 3000))
        expect(most == CGSize(width: 974, height: 654), "the arrow and the rim are left out: \(most)")
    }

    /// The screen that is checked now. Other programs at this Mac have screens of their own, which go with them.
    private static var checked: CGDirectDisplayID?
    private static func number(of screen: NSScreen) -> CGDirectDisplayID? {
        screen.deviceDescription[.init("NSScreenNumber")] as? CGDirectDisplayID
    }
    /// It went away in the middle, so what is read of a window there says nothing.
    private static var isGone: Bool { checked != nil && !NSScreen.screens.contains { number(of: $0) == checked } }

    /// Runs `work` for every screen, and says which one went away meanwhile. One at least has to stay.
    private static func onEachScreen(_ screens: [(Int, NSScreen)], _ work: (Int, NSScreen) -> Void) {
        var stayed = 0
        for (index, screen) in screens {
            checked = number(of: screen)
            if !isGone { work(index + 1, screen) }
            if isGone { say("  NOT CHECKED to the end: screen \(index + 1) went away") } else { stayed += 1 }
        }
        checked = nil
        expect(stayed > 0, "a screen that stays")
    }

    /// A window at each corner and each side of every screen, with a place at that end of it.
    private static func places(_ work: (NSWindow, NSView, NSRect, String) -> Void) {
        onEachScreen(Array(NSScreen.screens.enumerated())) { number, screen in
            let visible = screen.visibleFrame
            let size = CGSize(width: 260, height: 180)
            for (x, column) in [(0.0, "left"), (0.5, "middle"), (1.0, "right")] {
                for (y, row) in [(0.0, "bottom"), (0.5, "middle"), (1.0, "top")] where !isGone {
                    let window = NSWindow(
                        contentRect: .init(
                            x: visible.minX + x * (visible.width - size.width),
                            y: visible.minY + y * (visible.height - size.height), width: size.width,
                            height: size.height), styleMask: [.borderless], backing: .buffered, defer: false)
                    window.isReleasedWhenClosed = false
                    window.stitchFollowViewer()
                    let view = NSView()
                    window.contentView = view
                    window.orderFrontRegardless()
                    let place = NSRect(x: x * (size.width - 40), y: y * (size.height - 20), width: 40, height: 20)
                    work(window, view, place, "\(row) \(column) of screen \(number)")
                    window.close()
                }
            }
        }
    }

    static func popoverOnScreens() {
        let screens = NSScreen.screens
        for (number, screen) in screens.enumerated() {
            say("  screen \(number + 1): \(screen.frame), visible \(screen.visibleFrame), scale \(screen.backingScaleFactor)")
        }
        guard screens.count > 1 else { return say("  NOT CHECKED: there is no second screen") }
        let view = NSView()
        let window = middleWindow(view)
        let popover = StitchPopover { Color.gray.frame(width: 700, height: 400) }
        popover.behavior = .applicationDefined
        popover.show(of: view)
        rest()
        onEachScreen(Array(screens.enumerated().reversed())) { number, screen in
            let visible = screen.visibleFrame
            window.setFrameOrigin(NSPoint(x: visible.maxX - 300, y: visible.minY))
            settle()
            isInside(popover, "after the window moved to screen \(number)")
            expect(
                isGone || popover.window.map { screen.frame.intersects($0.frame) } == true,
                "it went with the window to screen \(number)")
        }
        popover.close()
        window.close()
    }

    /// How far a window goes over the edge of what its screen shows; not above 0 when all of it is seen.
    private static func over(_ window: NSWindow?) -> CGFloat? {
        guard let window, let screen = window.screen?.visibleFrame else { return nil }
        let frame = window.frame
        return max(
            frame.maxX - screen.maxX, screen.minX - frame.minX, frame.maxY - screen.maxY, screen.minY - frame.minY)
    }

    private static func isInside(_ popover: StitchPopover, _ what: String) {
        guard !isGone else { return }
        guard let window = popover.window else { return expect(false, "\(what): it is open") }
        guard let over = over(window) else { return expect(false, "\(what): on no screen at all, \(window.frame)") }
        expect(over <= 0, "\(what): \(over) points over the edge, \(popover.window?.frame ?? .zero)")
    }

    /// The window goes to each corner of the screen it is on. macOS tells of no other screen then.
    static func popoverMoves() {
        onEachScreen(Array(NSScreen.screens.enumerated())) { number, screen in
            let visible = screen.visibleFrame
            let view = NSView()
            let window = middleWindow(view)
            let size = window.frame.size
            for edge in Edge.allCases {
                window.setFrameOrigin(.init(x: visible.midX - size.width / 2, y: visible.midY - size.height / 2))
                rest()
                let popover = StitchPopover { Color.gray.frame(width: 500, height: 300) }
                popover.behavior = .applicationDefined
                popover.show(of: view, edge: edge)
                rest()
                for (x, y, corner) in [
                    (1.0, 0.0, "bottom right"), (0, 1, "top left"), (0, 0, "bottom left"), (1, 1, "top right"),
                ] {
                    window.setFrameOrigin(
                        .init(
                            x: visible.minX + x * (visible.width - size.width),
                            y: visible.minY + y * (visible.height - size.height)))
                    rest()
                    let name = "\(edge), its window moved to the \(corner) of screen \(number)"
                    isInside(popover, name)
                    let around = window.convertToScreen(view.convert(view.bounds, to: nil))
                    expect(
                        isGone || popover.window?.frame.insetBy(dx: -2, dy: -2).intersects(around) == true,
                        "\(name): it is beside its place, \(popover.window?.frame ?? .zero), \(around)")
                }
                popover.close()
            }
            window.close()
        }
    }

    static func popoverAtEdges() {
        places { _, view, place, name in
            for (width, height) in [(200.0, 120.0), (900, 100), (200, 600), (700, 500)] {
                for edge in Edge.allCases {
                    let popover = StitchPopover { Color.gray.frame(width: width, height: height) }
                    popover.behavior = .applicationDefined
                    popover.show(at: place, of: view, edge: edge)
                    rest()
                    isInside(popover, "\(Int(width))×\(Int(height)) \(edge) at \(name)")
                    popover.close()
                    expect(!popover.isShown && popover.window == nil, "it is closed")
                }
            }
        }
        for view in [NSView(), Flipped()] {
            let window = middleWindow(view)
            for (edge, name) in [(Edge.bottom, "under"), (.top, "over"), (.leading, "left"), (.trailing, "right")] {
                let place = NSRect(x: 100, y: 60, width: 40, height: 20)
                let around = window.convertToScreen(view.convert(place, to: nil))
                let popover = StitchPopover { Color.gray.frame(width: 120, height: 60) }
                popover.behavior = .applicationDefined
                popover.show(at: place, of: view, edge: edge)
                rest()
                let frame = popover.window?.frame ?? .zero
                let isThere =
                    switch edge {
                    case .bottom: frame.midY < around.minY
                    case .top: frame.midY > around.maxY
                    case .leading: frame.midX < around.minX
                    case .trailing: frame.midX > around.maxX
                    }
                expect(isThere, "\(name) in a \(view.isFlipped ? "flipped" : "plain") view: \(frame), \(around)")
                popover.close()
            }
            window.close()
        }
    }

    private static func middleWindow(_ view: NSView) -> NSWindow {
        let screen = NSScreen.main?.visibleFrame ?? .zero
        let window = NSWindow(
            contentRect: .init(x: screen.midX - 150, y: screen.midY - 100, width: 300, height: 200),
            styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = view
        window.stitchFollowViewer()
        window.orderFrontRegardless()
        return window
    }

    static func popoverGrows() {
        var overByHand: CGFloat = 0
        places { _, view, place, name in
            let growing = Growing(160, 60)
            let popover = StitchPopover { Card(growing: growing) }
            popover.behavior = .applicationDefined
            popover.show(at: place, of: view)
            // Each has room beside a place in the middle of a small screen too.
            for (width, height) in [(700.0, 60.0), (900, 260), (200, 120)] {
                growing.size = CGSize(width: width, height: height)
                wait("it is \(Int(width)) wide at \(name)") {
                    isGone || abs((popover.window?.contentView?.frame.width ?? 0) - width) < 60
                }
                rest()
                isInside(popover, "grown to \(Int(width))×\(Int(height)) at \(name)")
            }
            // As AppKit does when the window of its place moves.
            if !isGone, let window = popover.window, let screen = window.screen {
                window.setFrameOrigin(.init(x: window.frame.minX, y: screen.visibleFrame.minY - 40))
                rest()
                isInside(popover, "pushed over the edge at \(name)")
            }
            popover.close()

            // The same content, shown by hand. Only told: some versions of macOS keep it on the screen too.
            let again = Growing(160, 60)
            let byHand = NSPopover()
            let host = NSHostingController(rootView: Card(growing: again))
            host.sizingOptions = [.preferredContentSize]
            byHand.contentViewController = host
            byHand.animates = false
            // popover-place: to compare, what AppKit does alone
            byHand.show(relativeTo: place, of: view, preferredEdge: .minY)
            host.view.window?.stitchFollowViewer()
            again.size = CGSize(width: 900, height: 560)
            wait("it has grown by hand at \(name)") {
                isGone || (host.view.window?.contentView?.frame.width ?? 0) > 840
            }
            rest()
            overByHand = max(overByHand, over(host.view.window) ?? 0)
            // The control: what `isInside` asks sees one that is over the edge. Nobody brings this one back.
            if !isGone, let window = host.view.window, let screen = window.screen {
                window.setFrameOrigin(.init(x: window.frame.minX, y: screen.visibleFrame.minY - 40))
                expect((over(window) ?? 0) >= 40, "it is seen over the edge at \(name)")
            }
            byHand.close()
        }
        say("  by hand it goes \(Int(overByHand)) points over the edge")
    }

    static func popoverTooLarge() {
        func scroll(in view: NSView?) -> NSScrollView? {
            guard let view else { return nil }
            return (view as? NSScrollView) ?? view.subviews.lazy.compactMap { scroll(in: $0) }.first
        }
        let view = NSView()
        let window = middleWindow(view)
        let fixed = StitchPopover { Color.gray.frame(width: 300, height: 5_000) }
        fixed.behavior = .applicationDefined
        fixed.show(of: view)
        settle()
        isInside(fixed, "content that cannot be smaller")
        let inner = scroll(in: fixed.window?.contentView)
        expect(
            (inner?.documentView?.frame.height ?? 0) >= 5_000 && (inner?.contentSize.height ?? 9_999) < 4_000,
            "it scrolls: \(inner?.documentView?.frame.height ?? 0) in \(inner?.contentSize.height ?? 0)")
        fixed.close()

        let text = StitchPopover { Text(String(repeating: "A long sentence about a lamp. ", count: 200)).padding() }
        text.behavior = .applicationDefined
        text.show(of: view)
        settle()
        isInside(text, "a text without a width")
        expect((text.window?.frame.height ?? 0) > 60, "it wraps: \(text.window?.frame ?? .zero)")
        text.close()
        window.close()
    }

    @Observable final class Theme { var ground = Color.red }

    static func popoverGround() {
        let theme = Theme()
        let room = StitchPopoverRoom(
            around: .init(x: 500, y: 500, width: 10, height: 10), visible: .init(x: 0, y: 0, width: 1500, height: 900),
            wanted: .minYEdge, rim: 13)
        func look(_ ground: (@MainActor () -> AnyShapeStyle)?, _ work: ((Int, Int) -> NSColor?) -> Void) {
            let outer = NSView(frame: .init(x: 0, y: 0, width: 300, height: 200))
            let window = NSWindow(contentRect: outer.frame, styleMask: .borderless, backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            window.contentView = outer
            let host = NSHostingView(
                rootView: StitchPopoverContent(
                    room: room, content: AnyView(Color.blue.frame(width: 200, height: 100)), ground: ground))
            host.frame = .init(x: 50, y: 50, width: 200, height: 100)
            outer.addSubview(host)
            work { x, y in
                settle()
                outer.layoutSubtreeIfNeeded()
                guard let bitmap = outer.bitmapImageRepForCachingDisplay(in: outer.bounds) else { return nil }
                outer.cacheDisplay(in: outer.bounds, to: bitmap)
                let scale = bitmap.pixelsWide / 300
                return bitmap.colorAt(x: x * scale, y: y * scale)?.usingColorSpace(.sRGB)
            }
        }
        // Eight points past each edge, where the arrow can be.
        let past = [(150, 42), (150, 158), (42, 100), (258, 100)]
        look({ AnyShapeStyle(theme.ground) }) { color in
            for (x, y) in past {
                expect((color(x, y)?.redComponent ?? 0) > 0.7, "the ground is past the edge at \(x), \(y)")
            }
            expect((color(150, 100)?.redComponent ?? 1) < 0.5, "and behind the content")
            theme.ground = .green
            for (x, y) in past {
                let now = color(x, y)
                expect((now?.greenComponent ?? 0) > (now?.redComponent ?? 1), "it changes with the theme at \(x), \(y)")
            }
        }
        look(nil) { color in
            expect((color(150, 42)?.alphaComponent ?? 1) < 0.1, "without one AppKit's own is seen")
        }

        let card = StitchPopover(ground: theme.ground) { Color.gray.frame(width: 120, height: 60) }
        let own = Mirror(reflecting: card).children.lazy.compactMap { $0.value as? NSPopover }.first
        expect(own?.animates == true, "the popover of AppKit is found")
        card.animates = false
        expect(own?.animates == false, "it closes at once from now on, not from the next time it is shown")
        let view = NSView()
        let window = middleWindow(view)
        card.behavior = .applicationDefined
        card.show(of: view)
        settle()
        isInside(card, "with a ground")
        expect((card.window?.contentView?.frame.width ?? 0) < 160, "the ground takes no room")
        card.close()
        window.close()
    }

    static func popoverLosesPlace() {
        func open(_ view: NSView, at place: NSRect? = nil, _ name: String, _ lose: () -> Void) {
            var closed = 0
            let popover = StitchPopover { Color.gray.frame(width: 120, height: 60) }
            popover.behavior = .applicationDefined
            popover.onClose = { closed += 1 }
            popover.show(at: place, of: view)
            settle()
            expect(popover.isShown && closed == 0, "\(name): it is open")
            lose()
            wait("\(name): it has closed") { !popover.isShown && popover.window == nil }
            settle()
            expect(closed == 1, "\(name): told once, not \(closed) times")
            expect(view.subviews.isEmpty, "\(name): nothing of it stays in the view")
        }
        let root = NSView()
        let window = middleWindow(root)
        func row() -> NSView {
            let row = NSView(frame: .init(x: 20, y: 60, width: 200, height: 20))
            root.addSubview(row)
            return row
        }
        let taken = row()
        open(taken, "taken out of the window") { taken.removeFromSuperview() }
        let hidden = row()
        open(hidden, "hidden") { hidden.isHidden = true }

        let scroll = NSScrollView(frame: .init(x: 0, y: 0, width: 300, height: 200))
        let list = Flipped(frame: .init(x: 0, y: 0, width: 280, height: 2_000))
        scroll.documentView = list
        root.addSubview(scroll)
        open(list, at: .init(x: 20, y: 40, width: 200, height: 20), "scrolled away") {
            scroll.contentView.scroll(to: .init(x: 0, y: 900))
        }
        let last = row()
        open(last, "the window was closed") { window.close() }

        let nowhere = StitchPopover { Color.gray.frame(width: 120, height: 60) }
        nowhere.show(of: NSView())
        expect(!nowhere.isShown, "a view in no window shows nothing")
    }
}
