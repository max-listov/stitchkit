import AppKit
import SwiftUI

/// The app's item in the menu bar. A click opens the panel, a right click the menu.
///
///     let item = StitchMenuBarItem(name: "Home", panel: .init(width: 340)) {
///         HomePanel(home: home).background(.regularMaterial)
///     } menu: {
///         app.quitItems(windowIsOpen: home.windowIsOpen)
///     }
///     item.button?.image = icon
@MainActor
final class StitchMenuBarItem {
    private let item: NSStatusItem
    private var session: StitchMenuSession?

    /// How the item looks: its image, its title and their font are the app's.
    var button: NSStatusBarButton? { item.button }
    /// What the pointer reads. It stays away while the panel is open, which it would cover.
    var toolTip: String? {
        get { session?.toolTip }
        set { if session?.toolTip != newValue { session?.toolTip = newValue } }
    }
    private(set) var isOpen = false
    var onOpenChange: ((Bool) -> Void)?

    /// `name` is what VoiceOver reads and the first tool tip. `given` is the item of an earlier build of
    /// the app in this process, from its `leave`.
    init<Panel: View>(
        name: String, panel layout: StitchMenuPanelLayout, in given: NSStatusItem? = nil,
        @ViewBuilder content: @escaping () -> Panel, menu: @escaping () -> [NSMenuItem] = { [] }
    ) {
        item = given ?? NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        item.button?.setAccessibilityLabel(name)
        session = StitchMenuSession(
            item: item,
            panel: StitchMenuPanelController(layout: layout) { AnyView(content()) },
            visibility: { [weak self] in
                self?.isOpen = $0
                self?.onOpenChange?($0)
            },
            contextMenu: {
                let items = menu()
                guard !items.isEmpty else { return nil }
                let menu = NSMenu()
                items.forEach(menu.addItem)
                return menu
            })
        toolTip = name
    }

    /// Closes the panel, for example before a window opens from it.
    func dismiss() { session?.dismiss() }

    /// Gives the place in the menu bar away, with its picture. This object does nothing any more.
    func leave() -> NSStatusItem {
        session?.shutdown()
        session = nil
        return item
    }

    func remove() {
        session?.shutdown()
        NSStatusBar.system.removeStatusItem(item)
    }
}

/// A panel belongs to the tracking session of its item. macOS 27 begins such a session for a click
/// and tells this object about it. A press without a mouse, by VoiceOver or a script, begins none, so
/// the session is made here then, as for every press before macOS 27.
@MainActor
final class StitchMenuSession: NSObject {
    private let item: NSStatusItem
    private let panel: StitchMenuPanelController
    private let visibility: (Bool) -> Void
    private let contextMenu: () -> NSMenu?
    private var localMonitor: Any?
    private var globalMonitor: Any?
    private let contextView = StitchContextClickView()
    var toolTip: String? {
        didSet { refreshButton() }
    }

    init(
        item: NSStatusItem, panel: StitchMenuPanelController, visibility: @escaping (Bool) -> Void,
        contextMenu: @escaping () -> NSMenu?
    ) {
        self.item = item
        self.panel = panel
        self.visibility = visibility
        self.contextMenu = contextMenu
        super.init()
        guard let button = item.button else { return }
        contextView.frame = button.bounds
        contextView.autoresizingMask = [.width, .height]
        contextView.open = { [weak self] in self?.showContextMenu() }
        button.addSubview(contextView)
        followSystemSession(true)
        // Where the system follows the mouse, a click does not call the action.
        button.target = self
        button.action = #selector(toggle)
        button.sendAction(on: .leftMouseDown)
    }

    func shutdown() {
        dismiss()
        hidePanel()
        contextView.removeFromSuperview()
        followSystemSession(false)
        item.button?.target = nil
        item.button?.action = nil
    }

    /// An action of the app, Escape and a click elsewhere end the session as a second click does.
    func dismiss() {
        if !cancelSystemSession() { hidePanel() }
    }

    /// Does nothing where the system has no such session, or the app is built with an SDK before it.
    private func followSystemSession(_ follow: Bool) {
        #if compiler(>=6.4)
            if #available(macOS 27.0, *) {
                item.expandedInterfaceDelegate = follow ? self : nil
            }
        #endif
    }

    private var hasSystemSession: Bool {
        #if compiler(>=6.4)
            if #available(macOS 27.0, *) { return item.expandedInterfaceSession != nil }
        #endif
        return false
    }

    private func cancelSystemSession() -> Bool {
        #if compiler(>=6.4)
            if #available(macOS 27.0, *), let session = item.expandedInterfaceSession {
                session.cancel()
                return true
            }
        #endif
        return false
    }

    private func begin() {
        guard !panel.isShown else { return }
        let openedAt = ProcessInfo.processInfo.systemUptime
        guard let button = item.button, let window = button.window,
            let screen = window.screen ?? NSScreen.main
        else {
            dismiss()
            return
        }
        panel.show(
            anchor: window.convertToScreen(button.convert(button.bounds, to: nil)),
            visibleFrame: screen.visibleFrame)
        refreshButton()
        visibility(true)
        observeDismissal(openedAt: openedAt)
    }

    private func hidePanel() {
        if let localMonitor { NSEvent.removeMonitor(localMonitor) }
        if let globalMonitor { NSEvent.removeMonitor(globalMonitor) }
        localMonitor = nil
        globalMonitor = nil
        NotificationCenter.default.removeObserver(
            self, name: NSApplication.didResignActiveNotification, object: NSApp)
        guard panel.isShown else { return }
        panel.close()
        visibility(false)
        refreshButton()
    }

    @objc private func toggle() {
        if panel.isShown { dismiss() } else { begin() }
        // The button resets its own highlight when tracking ends.
        DispatchQueue.main.async { [weak self] in self?.refreshButton() }
    }

    private func refreshButton() {
        // The tip of the item under the pointer would cover the head of the open panel.
        let tip = panel.isShown ? nil : toolTip
        if item.button?.toolTip != tip { item.button?.toolTip = tip }
        // The system lights the item of its own session.
        if !hasSystemSession { item.button?.highlight(panel.isShown) }
    }

    private func observeDismissal(openedAt: TimeInterval) {
        let clicks: NSEvent.EventTypeMask = [.leftMouseDown, .rightMouseDown, .otherMouseDown]
        localMonitor = NSEvent.addLocalMonitorForEvents(matching: clicks.union(.keyDown)) {
            [weak self] event in
            guard let self else { return event }
            return self.handle(event)
        }
        NotificationCenter.default.addObserver(
            self, selector: #selector(dismissUnlessOverButton),
            name: NSApplication.didResignActiveNotification, object: NSApp)
        // The menu bar may deliver a second press only as a global one. The press that opened the
        // panel may arrive here too, after the panel is open.
        globalMonitor = NSEvent.addGlobalMonitorForEvents(matching: clicks) { [weak self] event in
            guard event.timestamp > openedAt else { return }
            MainActor.assumeIsolated {
                guard let self else { return }
                let opensMenu = StitchContextClickView.handles(
                    event.type, modifiers: event.modifierFlags)
                if self.hasSystemSession, !opensMenu {
                    self.dismiss()
                } else {
                    self.dismissUnlessOverButton()
                }
            }
        }
    }

    @objc private func dismissUnlessOverButton() {
        if let button = item.button, let window = button.window,
            window.convertToScreen(button.convert(button.bounds, to: nil))
                .contains(NSEvent.mouseLocation)
        {
            return
        }
        dismiss()
    }

    private func handle(_ event: NSEvent) -> NSEvent? {
        if event.type == .keyDown {
            guard event.keyCode == 53 else { return event }
            dismiss()
            return nil
        }
        if Self.isOutside(event.window, panel: panel.window, button: item.button?.window) {
            dismiss()
        }
        return event
    }

    /// A sheet or a menu of the panel is a child of it, so a click there does not close it.
    static func isOutside(_ window: NSWindow?, panel: NSWindow, button: NSWindow?) -> Bool {
        guard let window, window !== button else { return false }
        var ancestor: NSWindow? = window
        while let current = ancestor {
            if current === panel { return false }
            ancestor = current.parent
        }
        return true
    }

    private func showContextMenu() {
        // The session ends after the menu: ending it first would send Escape to the app before.
        hidePanel()
        defer { dismiss() }
        guard let button = item.button, let menu = contextMenu() else { return }
        let point = NSPoint(
            x: button.bounds.minX, y: button.isFlipped ? button.bounds.maxY : button.bounds.minY)
        menu.popUp(positioning: nil, at: point, in: button)
    }
}

#if compiler(>=6.4)
@available(macOS 27.0, *)
extension StitchMenuSession: @MainActor NSStatusItemExpandedInterfaceDelegate {
    func statusItem(
        _ statusItem: NSStatusItem, didBegin session: NSStatusItemExpandedInterfaceSession
    ) {
        // A click on the item of a panel that was opened without a mouse closes it.
        if panel.isShown { session.cancel() } else { begin() }
    }

    func statusItemDidEndExpandedInterfaceSession(_ statusItem: NSStatusItem, animated: Bool) {
        hidePanel()
    }
}
#endif

/// Takes only the clicks of the context menu; the button keeps the others, the keyboard and the
/// drag that moves the item.
final class StitchContextClickView: NSView {
    var open: (() -> Void)?

    static func handles(_ type: NSEvent.EventType, modifiers: NSEvent.ModifierFlags) -> Bool {
        type == .rightMouseDown || (type == .leftMouseDown && modifiers.contains(.control))
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        guard let event = NSApp.currentEvent,
            Self.handles(event.type, modifiers: event.modifierFlags), frame.contains(point)
        else { return nil }
        return self
    }

    override func rightMouseDown(with event: NSEvent) { open?() }
    override func mouseDown(with event: NSEvent) { open?() }
}
