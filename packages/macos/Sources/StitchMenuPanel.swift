import AppKit
import SwiftUI

/// Where the panel stands and how large it may become. The app gives the width and may change the
/// rest.
nonisolated struct StitchMenuPanelLayout {
    var width: CGFloat
    /// Between the menu bar and the panel.
    var gap: CGFloat = 5
    /// To the left and the right edge of the screen.
    var sideMargin: CGFloat = 8
    var bottomMargin: CGFloat = 16
    /// The part of the screen's height that tall content may take before it scrolls.
    var maxHeightRatio: CGFloat = 0.86
    /// Seconds in which the panel appears; `0` shows it at once.
    var fadeIn: TimeInterval = 0

    func maxHeight(anchor: CGRect, visibleFrame: CGRect) -> CGFloat {
        let clearingBottom = floor(top(anchor, visibleFrame) - visibleFrame.minY - bottomMargin)
        return max(0, min(clearingBottom, floor(visibleFrame.height * maxHeightRatio)))
    }

    /// Centred under the item, inside the screen. The top edge stays while the content grows.
    func frame(contentHeight: CGFloat, anchor: CGRect, visibleFrame: CGRect) -> CGRect {
        let x = StitchPlacement.slide(
            (anchor.midX - width / 2).rounded(), length: width,
            from: visibleFrame.minX + sideMargin, to: visibleFrame.maxX - sideMargin)
        let height = min(
            maxHeight(anchor: anchor, visibleFrame: visibleFrame), ceil(contentHeight))
        return CGRect(
            x: x, y: top(anchor, visibleFrame) - height, width: width, height: height)
    }

    private func top(_ anchor: CGRect, _ visibleFrame: CGRect) -> CGFloat {
        min(anchor.minY, visibleFrame.maxY) - gap
    }
}

/// The natural size of the content in whole points, up to `maxHeight`.
///
/// A scroll view accepts any height it is offered, so it is asked for its natural one first. The
/// limit holds without an offer too: AppKit asks for the natural size and stretches the window to
/// it. Half a point would put the edge of the panel between two pixels.
nonisolated struct StitchFittingLayout: Layout {
    let maxHeight: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard let child = subviews.first else { return .zero }
        let natural = child.sizeThatFits(ProposedViewSize(width: proposal.width, height: nil))
        return CGSize(
            width: whole(natural.width),
            height: min(
                whole(natural.height), maxHeight, proposal.height.map(floor) ?? .infinity))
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

/// Takes the keyboard without activating the app and never becomes its main window.
final class StitchMenuPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    /// The Edit menu of an app that is not active does not get these keys, and a text field in the
    /// panel needs them. The key code serves a keyboard layout without Latin letters.
    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        let modifiers = event.modifierFlags.intersection([.command, .shift, .option, .control])
        guard event.type == .keyDown,
            let editor = firstResponder as? NSText ?? (firstResponder as? NSTextField)?.currentEditor()
        else { return super.performKeyEquivalent(with: event) }
        let key = event.charactersIgnoringModifiers?.lowercased() ?? ""
        func pressed(_ letter: String, _ code: UInt16) -> Bool { key == letter || event.keyCode == code }

        if modifiers == [.command, .shift], pressed("z", 6), editor.isEditable {
            editor.undoManager?.redo()
            return true
        }
        guard modifiers == .command else { return super.performKeyEquivalent(with: event) }
        if pressed("a", 0) {
            editor.selectAll(self)
        } else if pressed("c", 8) {
            editor.copy(self)
        } else if editor.isEditable, pressed("x", 7) {
            editor.cut(self)
        } else if editor.isEditable, pressed("v", 9) {
            editor.paste(self)
        } else if editor.isEditable, pressed("z", 6) {
            editor.undoManager?.undo()
        } else {
            return super.performKeyEquivalent(with: event)
        }
        return true
    }
}

/// The window of the panel. It is transparent: the background, the edge and everything else that
/// is seen belong to the content, which exists only while the panel is shown.
@MainActor
final class StitchMenuPanelController {
    let window: NSWindow
    private let layout: StitchMenuPanelLayout
    private let content: () -> AnyView
    private let hosting = NSHostingController(rootView: AnyView(EmptyView()))
    private var maxHeight: CGFloat = 0
    private var anchor = CGRect.zero
    private var visibleFrame = CGRect.zero
    private var sizeObservation: NSKeyValueObservation?

    var isShown: Bool { window.isVisible }

    init(layout: StitchMenuPanelLayout, content: @escaping () -> AnyView) {
        self.layout = layout
        self.content = content
        window = StitchMenuPanel(
            contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered,
            defer: true)
        window.isOpaque = false
        window.backgroundColor = .clear
        window.hasShadow = true
        window.level = .popUpMenu
        window.collectionBehavior = [
            .moveToActiveSpace, .fullScreenAuxiliary, .transient, .ignoresCycle,
        ]
        window.isReleasedWhenClosed = false
        window.hidesOnDeactivate = false
        // The app may be hidden. A window that can be hidden then does not come, or brings all the others
        // back with it, and a click on the item asks for this one alone.
        window.canHide = false
        window.animationBehavior = .none
        // The panel works while another app is active, where macOS keeps the tips of buttons back.
        window.allowsToolTipsWhenApplicationIsInactive = true
        hosting.sizingOptions = [.preferredContentSize]
        hosting.view.autoresizingMask = [.width, .height]
        window.contentView = hosting.view
        sizeObservation = hosting.observe(\.preferredContentSize, options: [.new]) {
            [weak self] _, _ in
            MainActor.assumeIsolated {
                guard let self, self.isShown else { return }
                self.layOut()
            }
        }
    }

    func show(anchor: CGRect, visibleFrame: CGRect) {
        self.anchor = anchor
        self.visibleFrame = visibleFrame
        maxHeight = layout.maxHeight(anchor: anchor, visibleFrame: visibleFrame)
        hosting.rootView = AnyView(
            StitchFittingLayout(maxHeight: maxHeight) { content().frame(width: layout.width) })
        layOut()
        window.stitchFollowViewer()
        window.alphaValue = layout.fadeIn > 0 ? 0 : StitchApp.viewer.alpha
        window.orderFrontRegardless()
        if StitchApp.viewer.isPerson { window.makeKey() }
        window.stitchFadeIn(over: layout.fadeIn)
    }

    func close() {
        guard isShown else { return }
        window.orderOut(nil)
        hosting.rootView = AnyView(EmptyView())
    }

    private func layOut() {
        let size = hosting.sizeThatFits(in: CGSize(width: layout.width, height: maxHeight))
        guard size.height > 0 else { return }
        let frame = layout.frame(
            contentHeight: size.height, anchor: anchor, visibleFrame: visibleFrame)
        guard frame != window.frame else { return }
        window.setFrame(frame, display: true)
        window.invalidateShadow()
    }
}
