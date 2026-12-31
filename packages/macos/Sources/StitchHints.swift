import AppKit
import SwiftUI

/// What stands beside a control while the pointer rests on it.
@MainActor
struct StitchHint {
    var words: String
    /// More than words, such as a larger picture. It is read when it is needed; nil shows nothing.
    var content: (@MainActor () async -> NSView?)?
    var delay: Duration = .milliseconds(350)
    /// Above the control and not under it, as far as the screen has room.
    var isAbove = false
    /// How long it stays while the pointer does not move; nil: as long as it rests there.
    var stays: Duration? = .seconds(10)
    /// The place in the view that this is about, such as a word of a text, in the coordinates of the view.
    /// The hint starts at its left edge. nil: the whole view, and the hint stands in the middle of it.
    var room: NSRect?
}

/// A view that says more than its `toolTip` can.
@MainActor
protocol StitchHinting: NSView {
    var stitchHint: StitchHint? { get }
}

/// What a control does, said under it soon after the pointer comes to rest there. The tool tips of
/// macOS come late and cannot be given another look, so this takes over the words a view has as its
/// `toolTip`, the buttons of the toolbar among them, and gives them back when the pointer leaves.
/// Each part of an `NSSegmentedControl` says its own. SwiftUI says its words with `stitchHint`. A control
/// that came under a pointer that stands says nothing until a hand moves it (`StitchHand`). While a button of
/// the mouse is down nothing is said, so no words come in the way of what is dragged.
///
///     StitchHints.shared.attach(to: window)
///
/// A view that follows the pointer itself says what it has at one place, and takes it back:
///
///     StitchHints.shared.enter(text, StitchHint(words: "A number", isAbove: true, room: word))
///     StitchHints.shared.leave(text)
@MainActor
final class StitchHints: NSResponder {
    static let shared = StitchHints()
    /// From one control to the next beside it nobody waits again.
    private static let follows: TimeInterval = 0.5

    /// What the words stand on. The system's glass, unless the app has its own.
    var bubble: (String) -> NSView = { StitchHintBubble($0) }
    /// What is shown now.
    private(set) var words: String?
    private(set) var panel: NSPanel?

    private let areas = NSMapTable<NSWindow, NSTrackingArea>.weakToStrongObjects()
    private weak var target: NSView?
    /// The words taken from `target`, which macOS would show a second time.
    private var taken: String?
    /// The part of `target` that they were taken from, when it is one control of several buttons.
    private var part: Int?
    private var coming: Task<Void, Never>?
    /// The pointer came with a button down. This comes with the first move after the release, which is
    /// measured from `from`.
    private var held: (hint: StitchHint, from: NSPoint?)?
    private var monitor: Any?
    private var lastSeen = Date.distantPast

    override private init() {
        super.init()
        NotificationCenter.default.addObserver(
            self, selector: #selector(leaveAll),
            name: NSApplication.didResignActiveNotification, object: nil)
    }
    required init?(coder: NSCoder) { nil }

    /// Speaks for every view of the window that has a `toolTip`. A second call changes nothing.
    func attach(to window: NSWindow) {
        // The view of the whole window: the toolbar is in it, and not in the content.
        guard areas.object(forKey: window) == nil, let root = window.contentView?.superview else { return }
        let area = NSTrackingArea(
            rect: .zero,
            options: [.mouseMoved, .mouseEnteredAndExited, .activeInActiveApp, .inVisibleRect],
            owner: self)
        root.addTrackingArea(area)
        areas.setObject(area, forKey: window)
    }

    func detach(from window: NSWindow) {
        if target?.window === window { leaveAll() }
        guard let area = areas.object(forKey: window) else { return }
        window.contentView?.superview?.removeTrackingArea(area)
        areas.removeObject(forKey: window)
    }

    override func mouseMoved(with event: NSEvent) {
        guard let window = event.window else { return }
        if StitchHand.shared.isMoving { return point(at: event.locationInWindow, in: window) }
        // The control may have gone from under a pointer that stands.
        if let target, target.window === window,
            !target.bounds.contains(target.convert(event.locationInWindow, from: nil))
        {
            leaveAll()
        }
    }
    override func mouseExited(with event: NSEvent) { leaveAll() }

    /// `place` is in the coordinates of the window.
    func point(at place: NSPoint, in window: NSWindow) {
        var view = window.contentView?.superview?.hitTest(place)
        // The pointer may be over a view that a control of several buttons is made of.
        var around = view
        while let one = around, !(one is NSSegmentedControl) { around = one.superview }
        if let group = around as? NSSegmentedControl, point(at: place, in: group) { return }
        while let one = view, one !== target, Self.hint(of: one) == nil { view = one.superview }
        guard let view else {
            // An area of SwiftUI hears itself when the pointer leaves it.
            if !(target is StitchHintArea.Area) { leaveAll() }
            return
        }
        guard view !== target, let hint = Self.hint(of: view) else { return }
        enter(view, hint)
        if !(view is any StitchHinting) { (taken, view.toolTip) = (hint.words, nil) }
    }

    /// False where the part under the pointer has no words of its own.
    private func point(at place: NSPoint, in group: NSSegmentedControl) -> Bool {
        let here = group.convert(place, from: nil)
        let index = (0..<group.segmentCount).first {
            let frame = Self.frame(of: $0, in: group)
            return frame.minX <= here.x && here.x < frame.maxX
        }
        if target === group, let part, part == index { return true }
        guard let index, let words = group.toolTip(forSegment: index), !words.isEmpty else {
            if target === group, part != nil { leaveAll() }
            return false
        }
        enter(group, StitchHint(words: words))
        (taken, part) = (words, index)
        group.setToolTip(nil, forSegment: index)
        return true
    }

    /// AppKit says where a part stands only to those who cannot see it.
    static func frame(of part: Int, in group: NSSegmentedControl) -> NSRect {
        let told = (group.cell?.accessibilityChildren() ?? group.accessibilityChildren() ?? [])
            .compactMap { ($0 as? NSAccessibilityElement)?.accessibilityFrame() }
        if told.count == group.segmentCount, told[part].width > 0, let window = group.window {
            return group.convert(window.convertFromScreen(told[part]), from: nil)
        }
        let width = group.bounds.width / CGFloat(max(1, group.segmentCount))
        return NSRect(x: CGFloat(part) * width, y: 0, width: width, height: group.bounds.height)
    }

    private static func hint(of view: NSView) -> StitchHint? {
        if let own = (view as? any StitchHinting)?.stitchHint { return own }
        guard let words = view.toolTip, !words.isEmpty else { return nil }
        return StitchHint(words: words)
    }

    func enter(_ view: NSView, _ hint: StitchHint) {
        let isNext = panel != nil || Date.now.timeIntervalSince(lastSeen) < Self.follows
        leaveAll()
        target = view
        monitor = NSEvent.addLocalMonitorForEvents(
            matching: [
                .leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel, .keyDown, .mouseMoved,
            ]
        ) { [weak self] event in
            self?.hear(event.type)
            return event
        }
        if StitchHand.shared.isPressed() {
            held = (hint, nil)
        } else {
            come(hint, at: view, after: isNext ? .milliseconds(40) : hint.delay)
        }
    }

    /// What happens while the pointer is on a view that has something to say.
    func hear(_ type: NSEvent.EventType) {
        guard type == .mouseMoved else { return hide() }
        guard let held, let target else { return }
        let hand = StitchHand.shared
        guard !hand.isPressed() else { return self.held = (held.hint, nil) }
        let here = hand.pointer()
        guard let from = held.from else { return self.held = (held.hint, here) }
        guard StitchHand.distance(here, from) > StitchHand.slack else { return }
        self.held = nil
        come(held.hint, at: target, after: held.hint.delay)
    }

    private func come(_ hint: StitchHint, at view: NSView, after delay: Duration) {
        coming = Task { [weak self, weak view] in
            try? await Task.sleep(for: delay)
            guard !Task.isCancelled else { return }
            let own = await hint.content?()
            guard !Task.isCancelled, let self, let view else { return }
            // A press over another app or in a loop of its own is not heard here.
            guard !StitchHand.shared.isPressed() else { return hide() }
            guard let content = hint.content == nil ? bubble(hint.words) : own else { return }
            show(content, of: hint, at: view)
            guard let stays = hint.stays else { return }
            try? await Task.sleep(for: stays)
            if !Task.isCancelled { hide() }
        }
    }

    func leave(_ view: NSView) { if view === target { leaveAll() } }

    @objc private func leaveAll() {
        if let taken, let target {
            if let part, let group = target as? NSSegmentedControl {
                // The app may have changed the parts or their words meanwhile.
                if part < group.segmentCount, group.toolTip(forSegment: part) == nil {
                    group.setToolTip(taken, forSegment: part)
                }
            } else if target.toolTip == nil {
                target.toolTip = taken
            }
        }
        (target, taken, part) = (nil, nil, nil)
        hide()
    }

    /// A press puts the words away, and they stay away until the pointer has been elsewhere.
    private func hide() {
        coming?.cancel()
        coming = nil
        held = nil
        if let monitor { NSEvent.removeMonitor(monitor) }
        monitor = nil
        guard let panel else { return }
        lastSeen = .now
        (self.panel, words) = (nil, nil)
        panel.parent?.removeChildWindow(panel)
        panel.orderOut(nil)
    }

    private func show(_ content: NSView, of hint: StitchHint, at view: NSView) {
        guard let window = view.window, window.isVisible, !view.isHiddenOrHasHiddenAncestor,
            let screen = window.screen
        else { return }
        var place = hint.room ?? view.bounds
        if let part, let group = view as? NSSegmentedControl, part < group.segmentCount {
            place = Self.frame(of: part, in: group)
        }
        let frame = Self.frame(
            of: content.frame.size, around: window.convertToScreen(view.convert(place, to: nil)),
            in: screen.visibleFrame, isAbove: hint.isAbove, startsWithIt: hint.room != nil)
        let panel = NSPanel(
            contentRect: frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered,
            defer: false)
        panel.isReleasedWhenClosed = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.ignoresMouseEvents = true
        panel.level = window.level
        panel.animationBehavior = .none
        panel.appearance = window.effectiveAppearance
        panel.contentView = content
        panel.setAccessibilityElement(false)
        panel.alphaValue = 0
        window.addChildWindow(panel, ordered: .above)
        panel.stitchFadeIn(over: 0.1)
        (self.panel, words) = (panel, hint.words)
    }

    /// Beside the control and inside the screen: on the other side where the wanted one has no room.
    nonisolated static func frame(
        of size: CGSize, around: CGRect, in visibleFrame: CGRect, isAbove: Bool,
        startsWithIt: Bool = false
    ) -> CGRect {
        let room = visibleFrame.insetBy(dx: 6, dy: 6)
        let edge = StitchPlacement.edge(
            for: size, around: around, in: room, wanted: isAbove ? .maxYEdge : .minYEdge, gap: 5)
        let y = edge == .maxYEdge ? around.maxY + 5 : around.minY - size.height - 5
        let x = StitchPlacement.slide(
            startsWithIt ? around.minX : around.midX - size.width / 2, length: size.width,
            from: room.minX, to: room.maxX)
        return CGRect(x: x, y: y, width: size.width, height: size.height)
    }
}

struct StitchHintArea: NSViewRepresentable {
    let words: () -> String
    var enterOnWindow = false

    final class Area: NSView {
        /// Read when the pointer comes: what they tell may change without the view being drawn again.
        var read: () -> String = { "" }
        var words: String { read() }
        var enterOnWindow = false
        private var trackingArea: NSTrackingArea?
        private let hand = StitchHandHover()

        override init(frame: NSRect) {
            super.init(frame: frame)
        }
        required init?(coder: NSCoder) { nil }

        private func installTrackingIfNeeded() {
            guard !enterOnWindow, trackingArea == nil else { return }
            let area = NSTrackingArea(
                rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect],
                owner: self)
            addTrackingArea(area)
            trackingArea = area
        }

        private func showIfNeeded() {
            let words = words
            guard !words.isEmpty, NSApp.isActive || window is NSPanel else { return }
            StitchHints.shared.enter(self, StitchHint(words: words))
        }

        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        /// The panel of the menu bar is open while another app is the active one.
        override func mouseEntered(with event: NSEvent) {
            hand.enter { [weak self] in self?.showIfNeeded() }
        }
        override func mouseExited(with event: NSEvent) {
            hand.leave()
            StitchHints.shared.leave(self)
        }
        override func viewWillMove(toWindow window: NSWindow?) {
            if window == nil {
                hand.leave()
                StitchHints.shared.leave(self)
            }
            super.viewWillMove(toWindow: window)
        }
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            if window != nil {
                installTrackingIfNeeded()
                if enterOnWindow { showIfNeeded() }
            }
        }
    }

    func makeNSView(context: Context) -> Area {
        let area = Area()
        area.read = words
        area.enterOnWindow = enterOnWindow
        return area
    }
    func updateNSView(_ area: Area, context: Context) {
        area.read = words
        area.enterOnWindow = enterOnWindow
    }
}

struct StitchHintModifier: ViewModifier {
    let words: () -> String
    @StitchState private var hovered = false

    func body(content: Content) -> some View {
        content
            .stitchHandHover { hovered = $0 }
            .background {
                if hovered {
                    StitchHintArea(words: words, enterOnWindow: true)
                }
            }
    }
}

extension View {
    /// `help`, said by `StitchHints`. Keys in brackets at the end, as in “Send (⌘⏎)”, stand quieter.
    /// The words are read when the pointer comes. Empty or `nil` hints mount no AppKit view.
    @ViewBuilder
    func stitchHint(_ words: @escaping @autoclosure () -> String?) -> some View {
        let current = words() ?? ""
        if current.isEmpty {
            self
        } else {
            modifier(StitchHintModifier(words: { words() ?? "" })).accessibilityHint(current)
        }
    }
}
