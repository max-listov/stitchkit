import AppKit

/// The toolbar of a window with a `StitchSplit`: the switch of the sidebar, and at the other end what the
/// app names. The window keeps it, so a section with other parts gets a toolbar of its own:
///
///     window.toolbar = StitchToolbar("Home.devices", [
///         .choice("Show", ["All", "On"], chosen: { model.filter }) { model.filter = $0 },
///         .search("Search", prompt: "Room, device", text: { model.search }) { model.search = $0 },
///         .button("Details", symbol: "sidebar.trailing", tip: "Show or hide details") { split.toggleDetails() },
///     ])
@MainActor
final class StitchToolbar: NSToolbar, NSToolbarDelegate, NSSearchFieldDelegate, NSMenuDelegate {
    /// One part. Its title is what macOS calls it in the menu of a narrow window, and no two are the same.
    @MainActor
    struct Part {
        fileprivate enum Kind {
            case choice([String], chosen: () -> Int, choose: (Int) -> Void)
            case search(prompt: String, text: () -> String, type: (String) -> Void)
            case menu(symbol: String, tip: String, items: () -> [NSMenuItem])
            case button(symbol: String, tip: String, press: () -> Void)
        }
        fileprivate let title: String
        fileprivate let kind: Kind

        /// One of a few, side by side.
        static func choice(
            _ title: String, _ choices: [String], chosen: @escaping () -> Int,
            choose: @escaping (Int) -> Void
        ) -> Part { Part(title: title, kind: .choice(choices, chosen: chosen, choose: choose)) }

        /// `prompt` stands in the empty field and says what can be found.
        static func search(
            _ title: String, prompt: String, text: @escaping () -> String,
            type: @escaping (String) -> Void
        ) -> Part { Part(title: title, kind: .search(prompt: prompt, text: text, type: type)) }

        /// `items` are asked for each time it opens.
        static func menu(
            _ title: String, symbol: String, tip: String, items: @escaping () -> [NSMenuItem]
        ) -> Part { Part(title: title, kind: .menu(symbol: symbol, tip: tip, items: items)) }

        static func button(
            _ title: String, symbol: String, tip: String, press: @escaping () -> Void
        ) -> Part { Part(title: title, kind: .button(symbol: symbol, tip: tip, press: press)) }
    }

    private let parts: [Part]

    /// macOS takes toolbars of one name for the same one, so a section has its own.
    init(_ name: String, _ parts: [Part] = []) {
        self.parts = parts
        super.init(identifier: name)
        delegate = self
        displayMode = .iconOnly
    }

    /// The app changed a choice or the text itself.
    func sync() {
        for item in items {
            switch part(item.itemIdentifier.rawValue)?.kind {
            case .choice(_, let chosen, _):
                (item.view as? NSSegmentedControl)?.selectedSegment = chosen()
            case .search(_, let text, _):
                // The same text again would move the cursor of a person who is typing.
                guard let field = (item as? NSSearchToolbarItem)?.searchField, field.stringValue != text()
                else { continue }
                field.stringValue = text()
            default: continue
            }
        }
    }

    /// Puts the cursor into the search, also of a toolbar that the window got a moment ago.
    func find() {
        // AppKit places the parts of a new toolbar with the next layout, and until then the field takes no cursor.
        NSApp.windows.first { $0.toolbar === self }?.layoutIfNeeded()
        items.lazy.compactMap { $0 as? NSSearchToolbarItem }.first?.beginSearchInteraction()
    }

    private func part(_ title: String?) -> Part? { parts.first { $0.title == title } }

    func toolbarDefaultItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] {
        [.toggleSidebar, .sidebarTrackingSeparator, .flexibleSpace] + parts.map { .init($0.title) }
    }
    func toolbarAllowedItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] {
        toolbarDefaultItemIdentifiers(toolbar)
    }

    func toolbar(
        _ toolbar: NSToolbar, itemForItemIdentifier id: NSToolbarItem.Identifier,
        willBeInsertedIntoToolbar flag: Bool
    ) -> NSToolbarItem? {
        guard let part = part(id.rawValue) else { return nil }
        let made: NSToolbarItem
        switch part.kind {
        case .choice(let choices, let chosen, _):
            let control = NSSegmentedControl(
                labels: choices, trackingMode: .selectOne, target: self, action: #selector(choose))
            control.identifier = .init(part.title)
            control.selectedSegment = chosen()
            made = NSToolbarItem(itemIdentifier: id)
            made.view = control
        case .search(let prompt, let text, _):
            let item = NSSearchToolbarItem(itemIdentifier: id)
            item.searchField.identifier = .init(part.title)
            item.searchField.delegate = self
            item.searchField.placeholderString = prompt
            item.searchField.stringValue = text()
            item.preferredWidthForSearchField = 220
            made = item
        case .menu(let symbol, let tip, _):
            let item = NSMenuToolbarItem(itemIdentifier: id)
            item.menu = NSMenu(title: part.title)
            item.menu.delegate = self
            item.showsIndicator = false
            item.image = NSImage(systemSymbolName: symbol, accessibilityDescription: part.title)
            item.toolTip = tip
            made = item
        case .button(let symbol, let tip, _):
            made = NSToolbarItem(itemIdentifier: id)
            made.image = NSImage(systemSymbolName: symbol, accessibilityDescription: part.title)
            made.toolTip = tip
            made.target = self
            made.action = #selector(press)
        }
        made.label = part.title
        return made
    }

    @objc private func choose(_ control: NSSegmentedControl) {
        guard case .choice(_, _, let choose) = part(control.identifier?.rawValue)?.kind else { return }
        choose(control.selectedSegment)
    }
    @objc private func press(_ item: NSToolbarItem) {
        guard case .button(_, _, let press) = part(item.itemIdentifier.rawValue)?.kind else { return }
        press()
    }
    func controlTextDidChange(_ notification: Notification) {
        guard let field = notification.object as? NSSearchField,
            case .search(_, _, let type) = part(field.identifier?.rawValue)?.kind
        else { return }
        type(field.stringValue)
    }
    func menuNeedsUpdate(_ menu: NSMenu) {
        guard case .menu(_, _, let items) = part(menu.title)?.kind else { return }
        menu.removeAllItems()
        items().forEach(menu.addItem)
    }
}

extension NSWindow {
    /// Its toolbar, for `sync()` and `find()`.
    var stitchToolbar: StitchToolbar? { toolbar as? StitchToolbar }
}
