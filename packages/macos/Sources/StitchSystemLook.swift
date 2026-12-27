import AppKit
import SwiftUI

// The surfaces macOS has a look for and gives an app no view of: the background of a panel in the menu bar,
// a tool tip, and a bar over the window of System Settings. Everything else that is seen is the app's.

extension View {
    /// The background of a panel in the menu bar: the system's popover material over what lies behind
    /// the window, and a plain one for a person who reduced transparency. Without `edge` it has the
    /// system's separator around it.
    func stitchPanelSurface(
        cornerRadius: CGFloat = 20, edge: Color? = nil, edgeWidth: CGFloat = 0.5
    ) -> some View {
        modifier(StitchPanelSurface(cornerRadius: cornerRadius, edge: edge, edgeWidth: edgeWidth))
    }
}

struct StitchPanelSurface: ViewModifier {
    let cornerRadius: CGFloat
    let edge: Color?
    let edgeWidth: CGFloat
    @Environment(\.accessibilityReduceTransparency) private var isOpaque

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        content
            .background {
                if isOpaque {
                    Color(nsColor: .windowBackgroundColor)
                } else {
                    StitchPanelMaterial(cornerRadius: cornerRadius)
                }
            }
            .clipShape(shape)
            .overlay {
                shape
                    .strokeBorder(
                        edge.map { AnyShapeStyle($0) }
                            ?? AnyShapeStyle(SeparatorShapeStyle().opacity(0.6)),
                        lineWidth: edgeWidth
                    )
                    .allowsHitTesting(false)
            }
    }
}

/// SwiftUI's own materials look only at the window they are in, and that of the panel is clear.
struct StitchPanelMaterial: NSViewRepresentable {
    let cornerRadius: CGFloat

    func makeNSView(context: Context) -> NSVisualEffectView {
        let view = NSVisualEffectView()
        view.material = .popover
        view.state = .active
        view.blendingMode = .behindWindow
        view.wantsLayer = true
        view.layer?.cornerCurve = .continuous
        view.layer?.masksToBounds = true
        return view
    }

    func updateNSView(_ view: NSVisualEffectView, context: Context) {
        view.layer?.cornerRadius = cornerRadius
    }
}

/// The words of a hint on glass. The keys that do the same stand after them, quieter.
final class StitchHintBubble: NSView {
    init(_ words: String, fontSize: CGFloat = 12) {
        let label = NSTextField(wrappingLabelWithString: "")
        label.attributedStringValue = Self.text(words, fontSize)
        label.isSelectable = false
        let text = label.sizeThatFits(
            NSSize(width: 300, height: CGFloat.greatestFiniteMagnitude))
        let size = NSSize(width: ceil(text.width) + 20, height: ceil(text.height) + 11)
        super.init(frame: NSRect(origin: .zero, size: size))
        label.frame = NSRect(x: 10, y: 5.5, width: ceil(text.width), height: ceil(text.height))
        let inside = NSView(frame: bounds)
        inside.addSubview(label)
        let radius = min(9, size.height / 2)
        addSubview(stitchSystemSurface(inside, radius: radius, material: .toolTip))
    }
    required init?(coder: NSCoder) { nil }

    static func text(_ words: String, _ fontSize: CGFloat) -> NSAttributedString {
        let font = NSFont.systemFont(ofSize: fontSize, weight: .medium)
        func part(_ text: some StringProtocol, _ color: NSColor) -> NSAttributedString {
            NSAttributedString(
                string: String(text), attributes: [.font: font, .foregroundColor: color])
        }
        let (told, keys) = split(words)
        let text = NSMutableAttributedString(attributedString: part(told, .labelColor))
        if let keys { text.append(part("  " + keys, .secondaryLabelColor)) }
        return text
    }

    /// “Send (⌘⏎)” is “Send” and the keys “⌘⏎”.
    nonisolated static func split(_ words: String) -> (words: String, keys: String?) {
        guard let keys = words.firstRange(of: /\ \((?:[⌘⌥⇧⌃]+.|[←→]|Esc)\)$/) else {
            return (words, nil)
        }
        return (String(words[..<keys.lowerBound]), String(words[keys].dropFirst(2).dropLast()))
    }
}

/// Glass, and before macOS 26 the material that stood there.
@MainActor
private func stitchSystemSurface(
    _ inside: NSView, radius: CGFloat, material: NSVisualEffectView.Material
) -> NSView {
    inside.autoresizingMask = [.width, .height]
    if #available(macOS 26, *) {
        let glass = NSGlassEffectView(frame: inside.frame)
        glass.autoresizingMask = [.width, .height]
        glass.cornerRadius = radius
        glass.contentView = inside
        return glass
    }
    let view = NSVisualEffectView(frame: inside.frame)
    view.autoresizingMask = [.width, .height]
    view.material = material
    view.state = .active
    view.wantsLayer = true
    view.layer?.cornerRadius = radius
    view.layer?.cornerCurve = .continuous
    view.layer?.masksToBounds = true
    view.addSubview(inside)
    return view
}

/// What `StitchAccessGuide` says over System Settings: the app, what to do with it, why, and the way back.
final class StitchAccessBar: NSView {
    private let words: NSTextField
    private let why: NSTextField?
    /// The edges, the icon, the button and the room between them.
    private static let around: CGFloat = 16 + 40 + 12 + 12 + 24 + 16

    /// `app` can be dragged into the list. nil: it is only shown.
    init(_ words: String, why: String?, app: URL?, back: (words: String, press: () -> Void)) {
        func label(_ words: String, _ font: NSFont, _ color: NSColor) -> NSTextField {
            let label = NSTextField(wrappingLabelWithString: words)
            label.font = font
            label.textColor = color
            label.isSelectable = false
            return label
        }
        self.words = label(words, .systemFont(ofSize: 13, weight: .semibold), .labelColor)
        self.why = why.map { label($0, .systemFont(ofSize: 12), .secondaryLabelColor) }
        super.init(frame: NSRect(x: 0, y: 0, width: 420, height: 72))
        let icon = StitchAccessIcon(app: app)
        let button = StitchAccessBack(back.words, press: back.press)
        let text = NSStackView(views: [self.words, self.why].compactMap { $0 })
        text.orientation = .vertical
        text.alignment = .leading
        text.spacing = 2
        let inside = NSView(frame: bounds)
        for view in [icon, text, button] {
            view.translatesAutoresizingMaskIntoConstraints = false
            inside.addSubview(view)
            view.centerYAnchor.constraint(equalTo: inside.centerYAnchor).isActive = true
        }
        NSLayoutConstraint.activate([
            icon.leadingAnchor.constraint(equalTo: inside.leadingAnchor, constant: 16),
            icon.widthAnchor.constraint(equalToConstant: 40),
            icon.heightAnchor.constraint(equalToConstant: 40),
            text.leadingAnchor.constraint(equalTo: icon.trailingAnchor, constant: 12),
            button.leadingAnchor.constraint(equalTo: text.trailingAnchor, constant: 12),
            button.widthAnchor.constraint(equalToConstant: 24),
            button.heightAnchor.constraint(equalToConstant: 24),
            button.trailingAnchor.constraint(equalTo: inside.trailingAnchor, constant: -16),
        ])
        addSubview(stitchSystemSurface(inside, radius: 18, material: .popover))
    }
    required init?(coder: NSCoder) { nil }

    /// The words may need more lines in another language.
    func height(for width: CGFloat) -> CGFloat {
        let room = NSSize(width: width - Self.around, height: .greatestFiniteMagnitude)
        let text = [words, why].compactMap { $0 }.map { label in
            label.preferredMaxLayoutWidth = room.width
            return ceil(label.sizeThatFits(room).height)
        }
        return max(72, text.reduce(0, +) + 2 + 28)
    }
}

/// Dragged into the list of System Settings it is the app itself, as from the Finder.
final class StitchAccessIcon: NSImageView, NSDraggingSource {
    private let app: URL?

    init(app: URL?) {
        self.app = app
        super.init(frame: NSRect(x: 0, y: 0, width: 40, height: 40))
        image = NSWorkspace.shared.icon(forFile: Bundle.main.bundlePath)
        imageScaling = .scaleProportionallyUpOrDown
        setAccessibilityLabel(StitchApp.name)
    }
    required init?(coder: NSCoder) { nil }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func resetCursorRects() { if app != nil { addCursorRect(bounds, cursor: .openHand) } }
    override func mouseDown(with event: NSEvent) {}
    override func mouseDragged(with event: NSEvent) {
        guard let app else { return }
        let item = NSDraggingItem(pasteboardWriter: app as NSURL)
        item.setDraggingFrame(bounds, contents: image)
        beginDraggingSession(with: [item], event: event, source: self)
    }
    func draggingSession(
        _ session: NSDraggingSession, sourceOperationMaskFor context: NSDraggingContext
    ) -> NSDragOperation { .copy }
}

/// Its panel never gets the keyboard, so the first click has to count.
final class StitchAccessBack: NSButton {
    private let press: () -> Void

    init(_ words: String, press: @escaping () -> Void) {
        self.press = press
        super.init(frame: NSRect(x: 0, y: 0, width: 24, height: 24))
        image = NSImage(systemSymbolName: "chevron.backward.circle", accessibilityDescription: words)
        symbolConfiguration = .init(pointSize: 18, weight: .regular)
        isBordered = false
        toolTip = words
        target = self
        action = #selector(pressed)
    }
    required init?(coder: NSCoder) { nil }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    @objc private func pressed() { press() }
}
