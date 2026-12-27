import AppKit

/// The menus that macOS expects of every app, and between them the app's own. Copy and paste work only
/// through them.
///
///     StitchMenu.install([
///         .app(quitItems: app.quitItems(windowIsOpen: true)),
///         .edit([.stitch("Find…", key: "f") { window.find() }]),
///         .init("View", sections),
///         .window([.stitch("Home", key: "0") { window.show() }]),
///     ])
@MainActor
struct StitchMenu {
    /// The words of the usual items, for an app in another language.
    @MainActor
    struct Words {
        var about = "About \(StitchApp.name)"
        var hide = "Hide \(StitchApp.name)"
        var edit = "Edit"
        var undo = "Undo"
        var redo = "Redo"
        var cut = "Cut"
        var copy = "Copy"
        var paste = "Paste"
        var selectAll = "Select All"
        var window = "Window"
        var minimize = "Minimize"
        var close = "Close"
    }
    static var words = Words()

    var title: String
    var items: [NSMenuItem]
    /// macOS lists the open windows in it.
    private var hasWindows = false

    init(_ title: String, _ items: [NSMenuItem]) { (self.title, self.items) = (title, items) }

    /// The menu with the name of the app. `own` stands under About, for example the settings.
    static func app(_ own: [NSMenuItem] = [], quitItems: [NSMenuItem]) -> StitchMenu {
        let about = NSMenuItem(
            title: words.about, action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)),
            keyEquivalent: "")
        let hide = NSMenuItem(
            title: words.hide, action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        return StitchMenu(StitchApp.name, separated([[about], own, [hide], quitItems]))
    }

    /// What every text field needs. `own` stands at the end, for example Find.
    static func edit(_ own: [NSMenuItem] = []) -> StitchMenu {
        let steps = [
            NSMenuItem(title: words.undo, action: Selector(("undo:")), keyEquivalent: "z"),
            NSMenuItem(title: words.redo, action: Selector(("redo:")), keyEquivalent: "Z"),
        ]
        let text = [
            NSMenuItem(title: words.cut, action: #selector(NSText.cut(_:)), keyEquivalent: "x"),
            NSMenuItem(title: words.copy, action: #selector(NSText.copy(_:)), keyEquivalent: "c"),
            NSMenuItem(title: words.paste, action: #selector(NSText.paste(_:)), keyEquivalent: "v"),
            NSMenuItem(
                title: words.selectAll, action: #selector(NSText.selectAll(_:)), keyEquivalent: "a"),
        ]
        return StitchMenu(words.edit, separated([steps, text, own]))
    }

    /// The groups with a line between them. An empty one has none.
    static func separated(_ groups: [[NSMenuItem]]) -> [NSMenuItem] {
        groups.filter { !$0.isEmpty }.reduce(into: []) { items, group in
            if !items.isEmpty { items.append(.separator()) }
            items.append(contentsOf: group)
        }
    }

    /// `own` stands first, for example what opens the window again. An app with a File menu has Close
    /// there and leaves it out here.
    static func window(_ own: [NSMenuItem] = [], closes: Bool = true) -> StitchMenu {
        let minimize = NSMenuItem(
            title: words.minimize, action: #selector(NSWindow.performMiniaturize(_:)),
            keyEquivalent: "m")
        var menu = StitchMenu(words.window, own + [minimize] + (closes ? [close()] : []))
        menu.hasWindows = true
        return menu
    }

    static func close(key: String = "w") -> NSMenuItem {
        NSMenuItem(
            title: words.close, action: #selector(NSWindow.performClose(_:)), keyEquivalent: key)
    }

    /// Puts the menus into the menu bar of the app.
    static func install(_ menus: [StitchMenu]) {
        let bar = NSMenu()
        for menu in menus {
            let made = NSMenu(title: menu.title)
            menu.items.forEach(made.addItem)
            bar.addItem(withTitle: menu.title, action: nil, keyEquivalent: "").submenu = made
            if menu.hasWindows { NSApp.windowsMenu = made }
        }
        NSApp.mainMenu = bar
    }
}

extension NSMenuItem {
    /// An item that does something of the app's own. `isOn` puts the check mark before it, and both
    /// questions are asked each time the menu opens or its key is pressed. macOS asks only in a menu that
    /// has `autoenablesItems`, as every menu does at first, and there `state` and `isEnabled` that are set
    /// by hand do not last.
    @MainActor static func stitch(
        _ title: String, key: String = "", _ modifiers: NSEvent.ModifierFlags = .command,
        isOn: @escaping () -> Bool = { false }, isEnabled: @escaping () -> Bool = { true },
        run: @escaping () -> Void
    ) -> NSMenuItem {
        let work = StitchMenuWork(run: run, isOn: isOn, isEnabled: isEnabled)
        let item = NSMenuItem(
            title: title, action: #selector(StitchMenuWork.press), keyEquivalent: key)
        item.keyEquivalentModifierMask = modifiers
        item.target = work
        // The item does not keep its target, and a copy that macOS makes of the item needs it too.
        item.representedObject = work
        return item
    }
}

@MainActor
final class StitchMenuWork: NSObject, NSMenuItemValidation {
    private let run: () -> Void
    private let isOn: () -> Bool
    private let isEnabled: () -> Bool

    init(run: @escaping () -> Void, isOn: @escaping () -> Bool, isEnabled: @escaping () -> Bool) {
        (self.run, self.isOn, self.isEnabled) = (run, isOn, isEnabled)
    }

    @objc func press() { run() }

    func validateMenuItem(_ item: NSMenuItem) -> Bool {
        item.state = isOn() ? .on : .off
        return isEnabled()
    }
}
