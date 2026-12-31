import AppKit
import SwiftUI

/// The parts around a window. Nobody sees the windows, except with `--on-screen`.
extension ShellCheck {
    static func windows() {
        group("hints", hints)
        group("hints of a part", hintsOfParts)
        group("hints at a place", hintsAtPlaces)
        group("hints of SwiftUI", hintsOfSwiftUI)
        group("menu", menu)
        group("notifications", notifications)
        group("questions to the owner", ownerAsks)
        group("window", window)
        group("viewers", viewers)
        group("camera", camera)
        group("release", release)
        group("live place", livePlace)
        group("sides", sides)
        group("toolbar", toolbar)
        group("stands", stands)
        group("show", show)
        group("program", program)
        group("service", service)
        group("service without a status", serviceWithoutStatus)
        group("marks", marks)
        group("look", look)
    }

    static func wait(_ what: String, _ isTrue: () -> Bool) {
        let end = Date(timeIntervalSinceNow: 5)
        while !isTrue() {
            guard Date.now < end else { return expect(false, "never: \(what)") }
            RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.02))
        }
    }

    /// Runs `work` to its end while the main thread goes on.
    static func complete(_ work: @escaping @MainActor () async -> Void) {
        var isDone = false
        Task {
            await work()
            isDone = true
        }
        wait("the end of the work") { isDone }
    }

    // MARK: Menu

    private static func menu() {
        var (found, isOn, isEnabled) = (0, false, false)
        let life = StitchApp { _ in }
        StitchMenu.install([
            .app(quitItems: life.quitItems(windowIsOpen: true)),
            .edit([.stitch("Find…", key: "f") { found += 1 }]),
            .init("View", [.stitch("Journal", isOn: { isOn }, isEnabled: { isEnabled }) { found += 10 }]),
            .window([.stitch("Check", key: "0") {}]),
        ])
        guard let bar = NSApp.mainMenu else { return expect(false, "a main menu") }
        let menus = bar.items.compactMap(\.submenu)
        expect(menus.map(\.title) == [StitchApp.name, "Edit", "View", "Window"], "\(menus.map(\.title))")
        guard menus.count == 4 else { return }
        expect(NSApp.windowsMenu === menus[3], "macOS lists the windows in it")
        let keys = menus[1].items.filter { !$0.isSeparatorItem }.map(\.keyEquivalent)
        expect(keys == ["z", "Z", "x", "c", "v", "a", "f"], "\(keys)")
        expect(menus[3].items.map(\.title) == ["Check", "Minimize", "Close"], "the usual items")
        expect(StitchMenu.window(closes: false).items.map(\.title) == ["Minimize"], "Close is elsewhere")

        menus[1].performActionForItem(at: menus[1].numberOfItems - 1)
        expect(found == 1, "the item does its work")
        menus[2].update()
        expect(!menus[2].items[0].isEnabled && menus[2].items[0].state == .off, "it cannot be used now")
        (isOn, isEnabled) = (true, true)
        menus[2].update()
        expect(menus[2].items[0].isEnabled && menus[2].items[0].state == .on, "and now it can")
        NSApp.mainMenu = nil
    }

    // MARK: Window

    private static func label(_ text: String) -> NSViewController {
        .stitchHosted(Text(text).frame(width: 40, height: 20))
    }

    /// What the person would have, and what the Dock really has: that is the same only on the screen.
    private static func hasIcon(_ isThere: Bool) -> Bool {
        let isReal = NSApp.activationPolicy() == .regular
        return StitchApp.hasDockIcon == isThere && isReal == (isOnScreen && isThere)
    }

    private static func window() {
        expect(
            NSWindow.stitchPlace("10 20 300 200 0 0 1512 944 ")
                == CGRect(x: 10, y: 20, width: 300, height: 200), "the place that macOS keeps")
        expect(NSWindow.stitchPlace("10 20 0 200") == nil, "no place")

        var (made, released) = (0, 0)
        let main = StitchWindow(.init(size: .init(width: 420, height: 300), hasHints: true)) {
            made += 1
            return label("one")
        }
        main.didOpen = { $0.title = "Check" }
        main.didRelease = { released += 1 }
        expect(!main.isOpen && made == 0, "nothing exists before it is opened")
        // An app chooses what the window shows before it comes.
        main.prepare()
        expect(main.window?.isVisible == false, "prepared and not on screen")
        main.show(as: .behind)
        guard let window = main.window else { return expect(false, "a window") }
        settle()
        expect(window.isVisible && window.title == "Check" && made == 1, "it is there")
        expect(window.contentLayoutRect.width == 420, "the content does not set the size")
        expect(hasIcon(true), "with a Dock icon")
        expect(isOnScreen || window.alphaValue == 0, "a check shows it to nobody")
        expect(!isInFront, "and nobody is disturbed")
        expect(window.stitchStands != .closed, "it stands somewhere")

        let second = StitchWindow(.init(size: .init(width: 200, height: 120))) { label("two") }
        second.show(as: .behind)
        second.close()
        expect(!second.isOpen && hasIcon(true), "the icon stays for the other one")

        // The next build in the same process takes the window as it stands.
        let (frame, number) = (window.frame, window.windowNumber)
        let given = main.leave()
        expect(given === window && !main.isOpen && window.isVisible, "given away and still on screen")
        let next = StitchWindow(.init(size: .init(width: 700, height: 600))) { label("three") }
        next.take(window)
        expect(next.window?.windowNumber == number && window.frame == frame, "at its place")
        expect(released == 1, "the build before lets go of what it had for the window")

        let sheet = NSPanel(
            contentRect: .init(x: 0, y: 0, width: 100, height: 60), styleMask: [.titled],
            backing: .buffered, defer: false)
        sheet.stitchFollowViewer()
        window.beginSheet(sheet)
        next.close()
        settle()
        expect(!window.isVisible && window.attachedSheet == nil, "a sheet goes with it")
        expect(window.contentViewController == nil && !next.isOpen, "its views are taken out")
        expect(hasIcon(false), "the last window takes the icon with it")

        // Taking a freshly created NSWindow (whose AppKit default is isReleasedWhenClosed == true)
        // disables release-when-closed and clears toolbar/window delegates when closing.
        let raw = NSWindow(
            contentRect: CGRect(x: 0, y: 0, width: 240, height: 160),
            styleMask: [.titled, .closable],
            backing: .buffered,
            defer: false)
        expect(raw.isReleasedWhenClosed == true, "fresh NSWindow starts with AppKit default isReleasedWhenClosed")
        let bar = StitchToolbar("Check.take", [])
        raw.toolbar = bar
        let adopted = StitchWindow(.init(size: .init(width: 240, height: 160))) { label("taken") }
        adopted.take(raw)
        expect(raw.isReleasedWhenClosed == false, "take disables isReleasedWhenClosed")
        adopted.close()
        autoreleasepool { settle() }
        expect(
            bar.delegate == nil && raw.toolbar == nil && raw.delegate == nil,
            "windowWillClose detaches toolbar and window delegates")
        expect(!adopted.isOpen, "taken window closes cleanly")
    }

    private final class Kept { weak var controller: NSViewController? }

    /// Whether the content that `work` puts into a window is gone afterwards. An app empties its pool
    /// after every event, and a check that never returns to `NSApplication` has to do both itself.
    private static func releases(_ work: (Kept) -> Void) -> Bool {
        let kept = Kept()
        autoreleasepool { work(kept) }
        let end = Date(timeIntervalSinceNow: 5)
        while kept.controller != nil, Date.now < end { events(for: 0.02) }
        return kept.controller == nil
    }

    private static func events(for seconds: TimeInterval) {
        let end = Date(timeIntervalSinceNow: seconds)
        repeat {
            autoreleasepool {
                let event = NSApp.nextEvent(matching: .any, until: end, inMode: .default, dequeue: true)
                if let event { NSApp.sendEvent(event) }
            }
        } while Date.now < end
    }

    /// The same steps with AppKit alone come first: when it keeps the views too, the others say nothing
    /// about these files.
    private static func release() {
        func content(_ kept: Kept) -> NSViewController {
            let controller = label("one")
            kept.controller = controller
            return controller
        }
        func shared(hasHints: Bool, _ kept: Kept) -> StitchWindow {
            StitchWindow(.init(size: .init(width: 420, height: 300), hasHints: hasHints)) { content(kept) }
        }
        func plain(_ kept: Kept) -> NSWindow {
            let window = NSWindow(
                contentRect: .init(x: 200, y: 300, width: 420, height: 300), styleMask: [.titled],
                backing: .buffered, defer: true)
            window.isReleasedWhenClosed = false
            window.contentViewController = content(kept)
            window.stitchFollowViewer()
            window.orderBack(nil)
            events(for: 0.3)
            return window
        }
        let closes = releases { kept in
            let window = plain(kept)
            window.contentViewController = nil
            window.close()
        }
        expect(closes, "AppKit alone keeps the views of a closed window")
        let swaps = releases { kept in
            let window = plain(kept)
            window.contentViewController = label("two")
            events(for: 0.3)
            window.close()
        }
        expect(swaps, "AppKit alone keeps views that others took the place of")

        for hasHints in [false, true] {
            let hints = hasHints ? "with hints" : "without hints"
            let isClosed = releases { kept in
                let window = shared(hasHints: hasHints, kept)
                window.show(as: .behind)
                events(for: 0.3)
                window.close()
            }
            expect(isClosed, "a closed window keeps its views, \(hints)")
            let isTaken = releases { kept in
                let window = shared(hasHints: hasHints, kept)
                window.show(as: .behind)
                events(for: 0.3)
                guard let given = window.leave() else { return expect(false, "a window to give away") }
                let next = StitchWindow(.init(size: .init(width: 420, height: 300))) { label("two") }
                next.take(given)
                events(for: 0.3)
                next.close()
            }
            expect(isTaken, "the views of the build before stay after the handover, \(hints)")
        }
    }

    /// Ten rows of 40 points in a window that shows five of them.
    private final class Rows: NSObject, NSTableViewDataSource {
        /// The rows that came in above the first ones.
        var new = 0
        func numberOfRows(in tableView: NSTableView) -> Int { 10 + new }
        func tableView(
            _ tableView: NSTableView, objectValueFor column: NSTableColumn?, row: Int
        ) -> Any? { "row \(row)" }
    }

    private static func livePlace() {
        let (rows, table, scroll) = (Rows(), NSTableView(), NSScrollView())
        table.addTableColumn(NSTableColumn(identifier: .init("row")))
        (table.headerView, table.style, table.rowHeight) = (nil, .plain, 40)
        table.intercellSpacing = .zero
        table.dataSource = rows
        scroll.documentView = table
        let window = NSWindow(
            contentRect: .init(x: 200, y: 300, width: 300, height: 200), styleMask: [.titled],
            backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        scroll.frame = window.contentView?.bounds ?? .zero
        window.contentView?.addSubview(scroll)
        table.reloadData()
        window.layoutIfNeeded()
        expect(table.stitchReading { $0 } == nil, "a list at its top follows what is new")
        table.stitchResume(["row": "row 3", "offset": 12.0]) { (id: String) in Int(id.dropFirst(4)) }
        let reading = table.stitchReading { Int64($0) }
        expect(
            reading?["row"] as? Int64 == 3 && reading?["offset"] as? Double == 12,
            "the row that was read: \(String(describing: reading))")
        let named: Int64? = NSTableView.stitchRow(of: reading)
        expect(named == 3 && NSTableView.stitchRow(of: nil) as Int64? == nil, "its name")
        rows.new = 2
        table.reloadData()
        table.stitchResume(reading) { (id: Int64) in Int(id) + rows.new }
        expect(window.stitchScrolled == [212], "new rows above leave it: \(window.stitchScrolled)")
        rows.new = 0
        table.reloadData()
        table.stitchResume(reading) { (id: Int64) in Int(id) }
        let before = window.stitchScrolled
        expect(before == [132], "\(before)")
        table.stitchResume(["row": "gone", "offset": 1.0]) { (_: String) in nil }
        table.stitchResume(["row": "another kind", "offset": 1.0]) { (_: Int64) in 5 }
        expect(window.stitchScrolled == before, "a row that is gone changes nothing")
        complete {
            await window.stitchScroll(to: [80])
            expect(window.stitchScrolled == [80], "every list stands where it did")
        }
        window.close()
    }

    private static func sides() {
        let (pages, choice) = (StitchPages(), StitchSplit.Choice())
        func parts(main: NSViewController) -> StitchSplit {
            StitchSplit(
                name: nil, sidebar: .init(controller: label("list"), width: 170...260), main: main,
                minWidth: 300, details: .init(controller: label("details"), width: 200...380),
                choice: choice)
        }
        let split = parts(main: pages)
        let window = StitchWindow(.init(size: .init(width: 900, height: 400))) { split }
        window.show(as: .behind)
        let (one, two) = (label("one"), label("two"))
        pages.show(one)
        pages.show(two)
        expect(pages.children == [two] && one.view.superview == nil, "one page at a time")
        expect(!split.showsDetails, "no details at first")
        split.offerDetails()
        wait("the details") { split.showsDetails }
        split.toggleDetails()
        wait("their end") { !split.showsDetails }
        split.offerDetails()
        settle()
        expect(!split.showsDetails, "closed by the person, they stay closed")
        split.setDetails(open: true)
        expect(split.showsDetails, "a place that is opened as a whole has them")
        window.close()
        let again = parts(main: label("again"))
        again.offerDetails()
        expect(!again.showsDetails, "also in the next window")
    }

    // MARK: Toolbar

    private static func toolbar() {
        var (chosen, text, pressed, asked) = (1, "lamp", 0, 0)
        let window = StitchWindow(.init(size: .init(width: 900, height: 300))) {
            StitchSplit(
                name: nil, sidebar: .init(controller: label("list"), width: 170...260),
                main: label("main"), minWidth: 300)
        }
        window.didOpen = {
            $0.toolbar = StitchToolbar("Check.parts", [
                .choice("Show", ["All", "On"], chosen: { chosen }) { chosen = $0 },
                .menu("Filter", symbol: "line.3.horizontal.decrease", tip: "One room") {
                    asked += 1
                    return [.stitch("Kitchen") {}]
                },
                .search("Search", prompt: "Room, device", text: { text }) { text = $0 },
                .button("Details", symbol: "sidebar.trailing", tip: "Show or hide details") { pressed += 1 },
            ])
        }
        window.show(as: .behind)
        settle()
        autoreleasepool {
            guard let bar = window.window?.stitchToolbar else {
                return expect(false, "the window keeps its toolbar")
            }
            @MainActor func item(_ title: String) -> NSToolbarItem? { bar.items.first { $0.label == title } }
            expect(bar.items.first?.itemIdentifier == .toggleSidebar, "the switch of the sidebar")
            let control = item("Show")?.view as? NSSegmentedControl
            let field = (item("Search") as? NSSearchToolbarItem)?.searchField
            expect(control?.selectedSegment == 1 && field?.stringValue == "lamp", "what the app knows")
            expect(field?.placeholderString == "Room, device", "what can be found")
            control?.selectedSegment = 0
            control?.sendAction(control?.action, to: control?.target)
            expect(chosen == 0, "a choice")
            field?.stringValue = "door"
            bar.controlTextDidChange(.init(name: NSControl.textDidChangeNotification, object: field))
            expect(text == "door", "typed: \(text)")
            (chosen, text) = (1, "")
            bar.sync()
            expect(control?.selectedSegment == 1 && field?.stringValue == "", "the app changed it")
            if let details = item("Details") { NSApp.sendAction(details.action!, to: details.target, from: details) }
            expect(pressed == 1 && item("Details")?.toolTip == "Show or hide details", "a button")
            let menu = (item("Filter") as? NSMenuToolbarItem)?.menu
            expect(asked == 0, "not asked before it opens")
            for _ in 0..<2 { if let menu { menu.delegate?.menuNeedsUpdate?(menu) } }
            expect(asked == 2 && menu?.items.map(\.title) == ["Kitchen"], "asked each time: \(asked)")
        }
        if let window = window.window { finding(in: window) }
        window.close()
    }

    /// The Find command opens a section with a toolbar of its own and searches there, all in one turn.
    private static func finding(in window: NSWindow) {
        @MainActor func hasCursor() -> Bool {
            let search = window.toolbar?.items.lazy.compactMap { $0 as? NSSearchToolbarItem }.first
            guard let editor = search?.searchField.currentEditor() else { return false }
            return window.firstResponder === editor
        }
        for section in ["first", "second"] {
            window.toolbar = StitchToolbar("Check.find.\(section)", [
                .search("Search", prompt: "Room", text: { "" }) { _ in }
            ])
            expect(!hasCursor(), "nobody searches yet in the \(section)")
            window.stitchToolbar?.find()
            // The field opens first, and the cursor comes with the next turn. In a toolbar without a place it
            // never came, however long one waited.
            settle()
            expect(hasCursor(), "in the \(section), not \(String(describing: window.firstResponder))")
        }
        window.makeFirstResponder(nil)
        window.stitchToolbar?.find()
        settle()
        expect(hasCursor(), "again in a toolbar that has its place")
    }

    // MARK: Show

    /// The usual windows of the other apps, the one before all others first.
    private static func others() -> [Int] {
        let all =
            CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
            as? [[CFString: Any]] ?? []
        return all.compactMap { window -> Int? in
            guard window[kCGWindowLayer] as? Int == 0, (window[kCGWindowAlpha] as? Double ?? 1) > 0,
                window[kCGWindowOwnerPID] as? Int != Int(ProcessInfo.processInfo.processIdentifier)
            else { return nil }
            return window[kCGWindowNumber] as? Int
        }
    }

    /// Another app may open or close a window of its own meanwhile, so only those that are in both count.
    private static func keptOrder(_ before: [Int], _ after: [Int]) -> Bool {
        before.filter(after.contains) == after.filter(before.contains)
    }

    /// Only what covers a window stands before it, and not what the system lists before it.
    static func stands() {
        func at(_ number: Int, _ x: CGFloat, _ y: CGFloat, _ width: CGFloat, _ height: CGFloat)
            -> StitchStands.Shown
        { .init(number: number, frame: .init(x: x, y: y, width: width, height: height)) }
        let main = at(1, 0, 33, 1728, 1084)
        let (hidden, beside) = (at(2, 2158, 1591, 1000, 1052), at(3, 1728, 33, 400, 1084))
        let corner = at(4, 1700, 1100, 300, 300)
        func told(_ windows: [StitchStands.Shown], parts: Set<Int> = []) -> StitchStands {
            .among(windows, number: 1, parts: parts)
        }
        expect(told([main]) == .front, "alone")
        expect(told([hidden, main]) == .front, "a window on another screen covers nothing")
        expect(told([beside, main]) == .front, "nor does one that only touches it")
        expect(told([main, corner]) == .front, "nor one below it")
        expect(told([hidden, corner, main]) == .behind, "one that covers a corner does")
        expect(told([corner, main], parts: [4]) == .front, "but not its own sheet")
        expect(told([corner, hidden, main], parts: [2]) == .behind, "whatever else belongs to it")
        expect(told([hidden]) == .behind, "a window that is not on a screen stands before nothing")

        let shown = NSWindow.stitchShown
        let others = others()
        expect(shown.map(\.number).filter(others.contains) == others, "the system tells every place")
        expect(shown.allSatisfy { $0.frame.width > 0 && $0.frame.height > 0 }, "and every size")
    }

    private static func show() {
        var place = "home"
        let main = StitchWindow(.init(size: .init(width: 400, height: 300))) { label("page") }
        let show = StitchShow<String>(
            window: { _ in main.window },
            open: { asked, arrival in
                // The page “lost” is one that the app does not have.
                if let asked, asked != "lost" { place = asked }
                main.show(as: arrival)
            },
            current: { _ in main.isOpen ? place : nil })
        complete {
            let closed = await show.answer(nil, front: false)
            expect(closed.stands == .closed && closed.place == nil && !main.isOpen, "a look opens nothing")
            let around = others()
            let opened = await show.answer("devices", front: false)
            expect(opened.place == "devices" && opened.stands != .closed, "the place is open")
            let number = main.window?.windowNumber
            let frame = NSWindow.stitchShown.first { $0.number == number }?.frame ?? .null
            let isCovered = NSWindow.stitchShown.contains {
                around.contains($0.number) && $0.frame.intersects(frame)
            }
            expect(
                opened.stands == (isOnScreen && !isCovered ? .front : .behind),
                "behind the apps that cover it: \(opened.stands)")
            expect(keptOrder(around, others()), "whose windows keep their order")
            let front = await show.answer(nil, front: true)
            expect(front.place == "devices", "the place stays")
            // No place among the others can be told of a window that nobody sees.
            expect(!isOnScreen || front.stands == .front, "it stands before the others")
            expect(!isInFront, "and the keyboard is left alone")
            expect(keptOrder(around, others()), "the others keep their order below it")
            guard let window = main.window else { return expect(false, "the window") }
            let sheet = NSPanel(
                contentRect: .init(x: 0, y: 0, width: 100, height: 60), styleMask: [.titled],
                backing: .buffered, defer: false)
            sheet.stitchFollowViewer()
            window.beginSheet(sheet, completionHandler: nil)
            let busy = await show.answer("energy", front: false)
            expect(busy.isBusy && busy.place == "devices", "nobody loses what is being filled in")
            expect(!isOnScreen || busy.stands == .front, "its own sheet does not cover it: \(busy.stands)")
            window.endSheet(sheet)
        }
        main.close()
    }
}
