import AppKit
import SwiftUI

/// A popover with a view of SwiftUI beside a place in an `NSView`, all of it on the screen.
///
///     let card = StitchPopover { LampCard(lamp: lamp) }
///     card.show(at: row, of: table, edge: .bottom)
///
/// `NSPopover` finds its place once, for the size it has then, and a hosting controller tells its size only when
/// it has been laid out: shown by hand it opens narrow, grows from one edge and goes over the side of the screen.
/// Here the size comes first, and the place is looked for again when the content grows or the screen changes.
/// Content that is larger than the room gets what there is, and what cannot be smaller scrolls.
///
/// It stays alive while it is shown and closes when its place is gone: the view left the window or was hidden, the
/// place was scrolled away, the window was closed. In a view of SwiftUI use `.popover`, which does this itself.
@MainActor
final class StitchPopover: NSObject, NSPopoverDelegate {
    /// What closes it besides `close()`.
    var behavior: NSPopover.Behavior = .transient
    /// Also for the end of one that is open.
    var animates = true { didSet { popover.animates = isAnimated } }
    /// Runs once for each time it was shown, as soon as it begins to close.
    var onClose: (() -> Void)?

    /// Nobody else has to hold a popover that is open.
    private static var open: Set<StitchPopover> = []

    private let popover = NSPopover()
    private let host = NSHostingController(rootView: StitchPopoverContent(room: .init(), content: AnyView(EmptyView())))
    private var content: AnyView
    private var ground: (@MainActor () -> AnyShapeStyle)?
    private var wanted = CGRectEdge.minYEdge
    private var edge = CGRectEdge.minYEdge
    private var place: Place?
    private var sizeObservation: NSKeyValueObservation?
    private var heard: Set<Notification.Name> = []
    /// Between the content and the edge of the window, where the arrow is. The first window tells the true one.
    private static var rim: CGFloat?
    private var isPlacing = false
    /// What the screen of the place shows besides the Dock and the menu bar.
    private var visible = CGRect.zero

    init(@ViewBuilder _ content: () -> some View) {
        self.content = AnyView(content())
        super.init()
        popover.delegate = self
        host.sizingOptions = [.preferredContentSize]
        popover.contentViewController = host
    }

    /// `ground` lies behind the content and reaches into the arrow. A background of the content itself ends at its
    /// edge. It is asked for in a view, so a colour of an observed theme changes with it while the popover is open.
    convenience init(
        ground: @autoclosure @escaping @MainActor () -> some ShapeStyle, @ViewBuilder _ content: () -> some View
    ) {
        self.init(content)
        self.ground = { AnyShapeStyle(ground()) }
    }

    private var isAnimated: Bool { animates && StitchApp.viewer.isPerson }
    var isShown: Bool { place != nil }
    /// The window of the popover while it is open.
    var window: NSWindow? { isShown ? host.view.window : nil }

    /// Other content in the open popover. A view of the same type keeps its state.
    func update(@ViewBuilder _ content: () -> some View) {
        self.content = AnyView(content())
        if isShown { settle(asked: true) }
    }

    /// `rect` is in the coordinates of the view, nil is the whole view. `edge` is the side as it is seen, also in a
    /// flipped view; where it has no room, another one is taken. Shown again, it moves to the new place. A view
    /// that is in no window shows nothing.
    func show(at rect: NSRect? = nil, of view: NSView, edge: Edge = .bottom) {
        guard let parent = view.window, !view.isHiddenOrHasHiddenAncestor else { return }
        leavePlace()
        let isRightToLeft = view.userInterfaceLayoutDirection == .rightToLeft
        wanted =
            switch edge {
            case .top: .maxYEdge
            case .bottom: .minYEdge
            case .leading: isRightToLeft ? .maxXEdge : .minXEdge
            case .trailing: isRightToLeft ? .minXEdge : .maxXEdge
            }
        let place = Place(frame: rect ?? view.bounds)
        place.gone = { [weak self, weak place] in
            guard let self, let place, self.place === place else { return }
            close()
        }
        view.addSubview(place)
        self.place = place
        Self.open.insert(self)
        listen(to: parent, around: place)
        popover.behavior = behavior
        popover.animates = isAnimated
        settle(asked: true)
        // AppKit shows nothing beside what nobody can see.
        guard popover.isShown else { return ended() }
        hear(NSWindow.didResizeNotification, of: host.view.window, #selector(windowResized))
        // AppKit takes it along only after it has told that the window of the place moved.
        hear(NSWindow.didMoveNotification, of: host.view.window, #selector(placeMoved))
    }

    func close() {
        guard isShown else { return }
        if popover.isShown { popover.close() } else { ended() }
    }

    // MARK: The place

    /// Finds the side and the size. `asked`: also when all of it is on the screen now.
    private func settle(asked: Bool = false) {
        guard !isPlacing, let place, let parent = place.window else { return }
        let around = parent.convertToScreen(place.convert(place.bounds, to: nil))
        let centre = CGPoint(x: around.midX, y: around.midY)
        guard
            let visible = (NSScreen.screens.first { $0.frame.contains(centre) } ?? parent.screen)?
                .visibleFrame
        else { return }
        self.visible = visible
        if !asked, let window, visible.contains(window.frame) { return }
        isPlacing = true
        defer { isPlacing = false }

        ask(around: around, in: visible, of: place)
        guard let window = host.view.window else { return }
        window.stitchFollowViewer()
        if Self.rim == nil {
            Self.rim = max(0, (window.frame.width - popover.contentSize.width) / 2)
            ask(around: around, in: visible, of: place)
        }
        keepInside(visible)
    }

    /// AppKit keeps it on the screen, where the Dock and the menu bar are too.
    private func keepInside(_ visible: CGRect) {
        guard let window = host.view.window else { return }
        let inside = StitchPlacement.inside(window.frame, visible)
        if inside.origin != window.frame.origin { window.setFrameOrigin(inside.origin) }
    }

    private func ask(around: CGRect, in visible: CGRect, of place: NSView) {
        let room = StitchPopoverRoom(around: around, visible: visible, wanted: wanted, rim: Self.rim ?? 13)
        host.rootView = StitchPopoverContent(room: room, content: content, ground: ground)
        let size = host.sizeThatFits(in: visible.size)
        edge = room.edge(for: size)
        popover.contentSize = size
        // popover-place: the one call of AppKit, after the side and the size are known
        popover.show(relativeTo: place.bounds, of: place, preferredEdge: edge.ofView)
    }

    private func listen(to parent: NSWindow, around place: NSView) {
        hear(NSWindow.willCloseNotification, of: parent, #selector(placeIsGone))
        hear(NSWindow.didMoveNotification, of: parent, #selector(placeMoved))
        hear(NSWindow.didResizeNotification, of: parent, #selector(placeMoved))
        hear(NSWindow.didChangeScreenNotification, of: parent, #selector(screenChanged))
        hear(NSApplication.didChangeScreenParametersNotification, of: nil, #selector(screenChanged))
        if let clip = place.enclosingScrollView?.contentView {
            clip.postsBoundsChangedNotifications = true
            hear(NSView.boundsDidChangeNotification, of: clip, #selector(placeScrolled))
        }
        sizeObservation = host.observe(\.preferredContentSize, options: [.old, .new]) {
            [weak self] _, change in
            guard change.oldValue != change.newValue else { return }
            MainActor.assumeIsolated { self?.settle(asked: true) }
        }
    }

    private func hear(_ name: Notification.Name, of object: Any?, _ action: Selector) {
        heard.insert(name)
        NotificationCenter.default.addObserver(self, selector: action, name: name, object: object)
    }

    @objc private func placeIsGone() { close() }
    /// It grows step by step while it is animated.
    @objc private func windowResized() { if !isPlacing { keepInside(visible) } }
    @objc private func placeMoved() { settle() }
    @objc private func screenChanged() { settle(asked: true) }
    @objc private func placeScrolled() {
        guard let place else { return }
        // It is not cut off at the edges of the view, so it is empty for no place that was scrolled away.
        if !place.visibleRect.intersects(place.bounds) { close() } else { settle() }
    }

    private func leavePlace() {
        // By name: AppKit tells a delegate through the same center, and would be silent about the end.
        for name in heard { NotificationCenter.default.removeObserver(self, name: name, object: nil) }
        heard = []
        sizeObservation = nil
        guard let place else { return }
        self.place = nil
        place.gone = {}
        // It may be told of this by the view that is taking its subviews out.
        Task { place.removeFromSuperview() }
    }

    private func ended() {
        guard isShown else { return }
        leavePlace()
        Self.open.remove(self)
        onClose?()
    }

    func popoverWillClose(_ notification: Notification) { ended() }

    /// Stands at the place in the view, so that the popover follows it, and tells when it is gone.
    private final class Place: NSView {
        var gone: () -> Void = {}

        override func hitTest(_ point: NSPoint) -> NSView? { nil }
        override func viewDidHide() {
            super.viewDidHide()
            tell()
        }
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            if window == nil { tell() }
        }
        /// After the view is done with its subviews.
        private func tell() { Task { gone() } }
    }
}

extension CGRectEdge {
    /// The place is not flipped, so a side of it is the same side on the screen.
    fileprivate var ofView: NSRectEdge {
        switch self {
        case .minXEdge: .minX
        case .maxXEdge: .maxX
        case .minYEdge: .minY
        case .maxYEdge: .maxY
        }
    }
}

/// What the screen has for a popover beside its place.
nonisolated struct StitchPopoverRoom: Equatable, Sendable {
    var around = CGRect.zero
    var visible = CGRect.zero
    var wanted = CGRectEdge.minYEdge
    var rim: CGFloat = 0

    func edge(for content: CGSize) -> CGRectEdge {
        let window = CGSize(width: content.width + 2 * rim, height: content.height + 2 * rim)
        return StitchPlacement.edge(for: window, around: around, in: visible, wanted: wanted, turns: true)
    }

    /// The most that content of this size can have, at the side it would stand at.
    func limit(for content: CGSize) -> CGSize {
        let window = StitchPlacement.limit(at: edge(for: content), of: around, in: visible)
        return CGSize(
            width: max(1, floor(window.width - 2 * rim)), height: max(1, floor(window.height - 2 * rim)))
    }
}

struct StitchPopoverContent: View {
    let room: StitchPopoverRoom
    let content: AnyView
    var ground: (@MainActor () -> AnyShapeStyle)?

    var body: some View {
        StitchRoomLayout(room: room, isWindow: true) {
            ScrollView([.horizontal, .vertical]) {
                StitchRoomLayout(room: room, isWindow: false) { content }
            }
            .scrollBounceBehavior(.basedOnSize, axes: [.horizontal, .vertical])
        }
        // Outside of the scroll view, which cuts off what lies past its edge. AppKit cuts it to the popover.
        .background { if let ground { StitchPopoverGround(style: ground).padding(-80) } }
    }
}

/// A view of its own, so that what the style reads is observed here.
private struct StitchPopoverGround: View {
    let style: @MainActor () -> AnyShapeStyle
    var body: some View { Rectangle().fill(style()) }
}

/// The natural size of the content in whole points. Too large for the room, it is offered what there is: a list or
/// a text takes it and scrolls or wraps by itself. What stays larger keeps its size, and the window (`isWindow`)
/// ends at the limit, so it scrolls there.
nonisolated struct StitchRoomLayout: Layout {
    let room: StitchPopoverRoom
    let isWindow: Bool

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard let child = subviews.first else { return .zero }
        func size(_ width: CGFloat?, _ height: CGFloat?) -> CGSize {
            let size = child.sizeThatFits(ProposedViewSize(width: width, height: height))
            return CGSize(width: whole(size.width), height: whole(size.height))
        }
        var natural = size(nil, nil)
        let limit = room.limit(for: natural)
        if isWindow {
            return CGSize(width: min(natural.width, limit.width), height: min(natural.height, limit.height))
        }
        if natural.width > limit.width { natural = size(limit.width, nil) }
        if natural.height > limit.height { natural = size(min(natural.width, limit.width), limit.height) }
        return natural
    }

    func placeSubviews(
        in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()
    ) {
        subviews.first?.place(
            at: bounds.origin, anchor: .topLeading, proposal: ProposedViewSize(bounds.size))
    }

    private func whole(_ value: CGFloat) -> CGFloat {
        value.isFinite && value > 0 ? ceil(value) : 0
    }
}
