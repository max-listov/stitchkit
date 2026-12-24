import SwiftUI

/// `@State` is a macro since the macOS 27 SDK, and the plugin it needs comes only with Xcode. The type
/// behind it builds with the Command Line Tools alone.
private typealias StitchHoverState = SwiftUI.State

/// What lies over a control while the pointer is on it and while it is held down. The colours are
/// the app's; a clear one shows nothing.
nonisolated struct StitchHoverColors: Sendable {
    var over: Color
    var pressed: Color
}

/// How a button answers the pointer: it lights up under it, more so when it is held down, and not
/// at all while it is disabled. The app names its own kinds once:
///
///     extension ButtonStyle where Self == StitchHoverButtonStyle<Capsule> {
///         static var homeCapsule: Self { .init(shape: Capsule(), colors: .home) }
///     }
struct StitchHoverButtonStyle<S: Shape>: ButtonStyle {
    /// The light has this shape, and a click counts everywhere in it.
    let shape: S
    let colors: StitchHoverColors
    /// How far the light goes past a control that has no edges of its own, such as a bare icon. It
    /// then lies behind the control.
    var reach = CGSize.zero

    func makeBody(configuration: Configuration) -> some View {
        configuration.label.modifier(
            StitchHover(
                shape: shape, colors: colors, reach: reach, pressed: configuration.isPressed))
    }
}

extension View {
    /// The same for what is not a `Button`: a menu, or a control that repeats while it is held.
    func stitchHover<S: Shape>(
        _ shape: S, colors: StitchHoverColors, reach: CGSize = .zero, pressed: Bool = false
    ) -> some View {
        modifier(StitchHover(shape: shape, colors: colors, reach: reach, pressed: pressed))
    }
}

struct StitchHover<S: Shape>: ViewModifier {
    let shape: S
    let colors: StitchHoverColors
    let reach: CGSize
    let pressed: Bool
    @StitchHoverState private var over = false
    @Environment(\.isEnabled) private var enabled
    @Environment(\.stitchHoverShown) private var shown

    func body(content: Content) -> some View {
        content
            .background {
                if reach != .zero {
                    light.padding(.horizontal, -reach.width).padding(.vertical, -reach.height)
                }
            }
            .overlay { if reach == .zero { light } }
            .contentShape(shape)
            .onHover { over = $0 }
            .animation(.easeOut(duration: 0.12), value: over)
            .animation(.easeOut(duration: 0.08), value: pressed)
    }

    private var light: some View {
        shape.fill(color).allowsHitTesting(false)
    }

    private var color: Color {
        guard enabled else { return .clear }
        if pressed { return colors.pressed }
        return over || shown ? colors.over : .clear
    }
}

private nonisolated struct StitchHoverShownKey: EnvironmentKey {
    static let defaultValue = false
}

extension EnvironmentValues {
    /// Shows every control as it is under the pointer, for a picture of the panel.
    nonisolated var stitchHoverShown: Bool {
        get { self[StitchHoverShownKey.self] }
        set { self[StitchHoverShownKey.self] = newValue }
    }
}
