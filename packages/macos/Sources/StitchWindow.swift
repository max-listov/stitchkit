import AppKit
import SwiftUI

/// A window that exists only while it is open. Closing it releases its views and what they followed, and
/// the last one takes the Dock icon with it.
///
///     let window = StitchWindow(.init(name: "Home.Window", size: .init(width: 980, height: 680))) {
///         .stitchHosted(HomeView(store: store))
///     }
///     app.open = { window.show(as: $0) }
///     app.leave = { window.close() }
@MainActor
final class StitchWindow: NSObject, NSWindowDelegate {
    @MainActor
    struct Layout {
        /// macOS keeps the place and the size under it. Without a name the window opens in the middle.
        var name: String?
        var size: CGSize
        var minSize = CGSize(width: 480, height: 320)
        var style: NSWindow.StyleMask = [
            .titled, .closable, .miniaturizable, .resizable, .fullSizeContentView,
        ]
        /// `StitchHints` says the tool tips of the window.
        var hasHints = false
    }

    private(set) var window: NSWindow?
    var isOpen: Bool { window != nil }
    /// The window has its content: the title, the toolbar, the first section. It is not on screen yet,
    /// unless it was taken over from the build before.
    var didOpen: ((NSWindow) -> Void)?
    /// The window is closed or given away, so what only the open one needed can go. A window that is given
    /// away still shows the content, until the next build takes it in the same turn of the main thread.
    var didRelease: (() -> Void)?

    private let layout: Layout
    private let content: () -> NSViewController

    init(_ layout: Layout, content: @escaping () -> NSViewController) {
        (self.layout, self.content) = (layout, content)
    }

    func show(as arrival: StitchArrival = .person) {
        let window = prepare()
        // Not whether it was made now: an app prepares it first and chooses what it shows.
        let isNew = !window.isVisible && !window.isMiniaturized
        StitchApp.showInDock(as: arrival)
        window.stitchArrive(arrival, isNew: isNew)
    }

    /// The window with its content, not on screen yet when it was closed.
    @discardableResult
    func prepare() -> NSWindow {
        if let window { return window }
        let made = NSWindow(
            contentRect: CGRect(origin: .zero, size: layout.size), styleMask: layout.style,
            backing: .buffered, defer: true)
        made.isReleasedWhenClosed = false
        made.title = StitchApp.name
        made.toolbarStyle = .unified
        made.tabbingMode = .disallowed
        made.contentViewController = content()
        // The content has set its own size.
        made.setContentSize(layout.size)
        if let name = layout.name { made.stitchKeepPlace(as: name) } else { made.center() }
        adopt(made)
        return made
    }

    /// A quit by the person. An open sheet goes with the window.
    func close() {
        guard let window else { return }
        window.sheets.forEach { window.endSheet($0) }
        window.close()
    }

    /// Gives the window away with its content still in it, for the next build of the app in this process.
    func leave() -> NSWindow? {
        guard let window else { return nil }
        StitchHints.shared.detach(from: window)
        window.delegate = nil
        self.window = nil
        didRelease?()
        return window
    }

    /// Puts its own content into the window that the `leave` of the one before gave away. It stays where
    /// it is.
    func take(_ given: NSWindow) {
        let frame = given.frame
        given.contentViewController = content()
        given.setFrame(frame, display: true)
        adopt(given)
        given.layoutIfNeeded()
    }

    private func adopt(_ window: NSWindow) {
        window.isReleasedWhenClosed = false
        window.contentMinSize = layout.minSize
        window.delegate = self
        self.window = window
        if layout.hasHints { StitchHints.shared.attach(to: window) }
        didOpen?(window)
    }

    func windowWillClose(_ notification: Notification) {
        guard let window else { return }
        StitchHints.shared.detach(from: window)
        window.toolbar?.delegate = nil
        window.toolbar = nil
        window.delegate = nil
        window.contentViewController = nil
        self.window = nil
        didRelease?()
        StitchApp.hideInDock(afterClosing: window)
    }
}

extension NSViewController {
    /// SwiftUI in a window of AppKit. The window sets the size, and the content does not resize it.
    static func stitchHosted(_ root: some View) -> NSViewController {
        let controller = NSHostingController(rootView: root)
        controller.sizingOptions = []
        return controller
    }
}

/// Shows one page at a time. A page that is kept elsewhere comes back as it was left.
@MainActor
final class StitchPages: NSViewController {
    private(set) var current: NSViewController?

    override func loadView() { view = NSView() }

    func show(_ next: NSViewController?) {
        guard next !== current else { return }
        current?.view.removeFromSuperview()
        current?.removeFromParent()
        current = next
        guard let next else { return }
        addChild(next)
        next.view.frame = view.bounds
        next.view.autoresizingMask = [.width, .height]
        view.addSubview(next.view)
    }
}
