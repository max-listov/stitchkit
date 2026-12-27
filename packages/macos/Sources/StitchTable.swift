import AppKit

/// A column of a `StitchTable`.
@MainActor
struct StitchColumn {
    /// Its title, which is also its name for `cell`.
    var title: String
    var width: CGFloat
    var minWidth: CGFloat = 60
    /// Its content has a known length, so it takes no part of a wider table.
    var isFixed = false
    /// It is left out while the table is narrower than this, so the columns after it stay in sight.
    var fromWidth: CGFloat = 0
}

/// A long list as a native table: it draws only what is new or different, keeps the row that is read in its
/// place, and asks for older rows before the end is reached. The rows and what stands in them are the app's:
///
///     let list = StitchTable<Entry>(name: "Home.Activity", columns: columns) { entry, column, table in … }
///     list.onChoose = { records.selection = $0 }
///     list.onEnd = { records.loadMore() }
///     watch = StitchWatch({ records.records }) { list.show($0) }
///
/// Its look is that of `table`, which the app sets.
@MainActor
final class StitchTable<Row: Identifiable & Equatable>: NSObject, NSTableViewDataSource,
    NSTableViewDelegate, NSMenuDelegate
{
    let table = NSTableView()
    /// Put this one into the window.
    let scroll = NSScrollView()
    private(set) var rows: [Row] = []

    /// The person chose another row, or none.
    var onChoose: (Row.ID?) -> Void = { _ in }
    /// The end comes near. It is called often, so whoever loads already does nothing.
    var onEnd: () -> Void = {}
    /// The items of a click with the right button.
    var menu: (Row) -> [NSMenuItem] = { _ in [] }
    /// Stands in place of the rows while there are none. It is made each time anew.
    var empty: (() -> NSView)? { didSet { showEmpty() } }

    private let columns: [StitchColumn]
    private let cell: (Row, String, NSTableView) -> NSView?
    private var chosen: Row.ID?
    /// It is scrolled to as soon as its row is there.
    private var wanted: Row.ID?
    private var hidden: Set<String>?
    private var words: NSView?
    /// The table changes its own rows and its selection now.
    private var isUpdating = false

    /// macOS keeps the widths under `name`. `cell` gets the title of the column, and takes a used cell from
    /// the table with `makeView`.
    init(name: String?, columns: [StitchColumn], cell: @escaping (Row, String, NSTableView) -> NSView?) {
        (self.columns, self.cell) = (columns, cell)
        super.init()
        for column in columns {
            let made = NSTableColumn(identifier: .init(column.title))
            made.title = column.title
            made.width = column.width
            made.minWidth = column.minWidth
            if column.isFixed { made.resizingMask = .userResizingMask }
            table.addTableColumn(made)
        }
        table.columnAutoresizingStyle = .uniformColumnAutoresizingStyle
        table.autosaveName = name
        table.autosaveTableColumns = name != nil
        table.dataSource = self
        table.delegate = self
        table.menu = NSMenu()
        table.menu?.delegate = self
        scroll.documentView = table
        scroll.hasVerticalScroller = true
        scroll.contentView.postsBoundsChangedNotifications = true
        scroll.postsFrameChangedNotifications = true
        let center = NotificationCenter.default
        center.addObserver(
            self, selector: #selector(scrolled), name: NSView.boundsDidChangeNotification,
            object: scroll.contentView)
        center.addObserver(
            self, selector: #selector(resized), name: NSView.frameDidChangeNotification, object: scroll)
        center.addObserver(
            self, selector: #selector(dayChanged), name: .NSCalendarDayChanged, object: nil)
    }

    /// No row that stays may change its place among the others.
    func show(_ next: [Row]) {
        let old = Dictionary(uniqueKeysWithValues: rows.map { ($0.id, $0) })
        let kept = Set(next.map(\.id))
        let gone = IndexSet(rows.indices.filter { !kept.contains(rows[$0].id) })
        let new = IndexSet(next.indices.filter { old[next[$0].id] == nil })
        let changed = IndexSet(
            next.indices.filter { index in old[next[index].id].map { $0 != next[index] } ?? false })
        let reading = table.stitchReading { rows.indices.contains($0) ? rows[$0].id : nil }
        let isOther = gone.count == rows.count
        rows = next
        isUpdating = true
        if isOther {
            // No row is known, so it is another list.
            table.reloadData()
        } else {
            table.beginUpdates()
            table.removeRows(at: gone, withAnimation: [])
            table.insertRows(at: new, withAnimation: [])
            table.endUpdates()
            redraw(changed)
            table.stitchResume(reading) { (id: Row.ID) in rows.firstIndex { $0.id == id } }
        }
        isUpdating = false
        showEmpty()
        showChosen()
    }

    /// Selects this row, and none with nil. The list stays where it is: whoever reads it is not moved when
    /// the window comes back with a selection from before.
    func choose(_ id: Row.ID?) {
        chosen = id
        if wanted != id { wanted = nil }
        showChosen()
    }

    /// Selects this row and scrolls to it, for a place that somebody asked for, as from a notice. A row that
    /// is not loaded yet is scrolled to when it comes, unless another one is chosen before.
    func reveal(_ id: Row.ID) {
        (chosen, wanted) = (id, id)
        showChosen()
    }

    /// The time of a row can read otherwise on another day. This does not come on the main thread.
    @objc nonisolated private func dayChanged() { Task { @MainActor in redraw() } }

    /// Draws every row again, for something that is not in the rows. A new day does it by itself.
    func redraw() { redraw(IndexSet(rows.indices)) }

    private func redraw(_ indexes: IndexSet) {
        table.reloadData(
            forRowIndexes: indexes, columnIndexes: IndexSet(table.tableColumns.indices))
    }

    private func showChosen() {
        let row = chosen.flatMap { id in rows.firstIndex { $0.id == id } } ?? -1
        if row != table.selectedRow {
            isUpdating = true
            defer { isUpdating = false }
            // An empty set selects none.
            table.selectRowIndexes(row < 0 ? [] : [row], byExtendingSelection: false)
        }
        guard row >= 0, wanted != nil else { return }
        wanted = nil
        table.scrollRowToVisible(row)
    }

    private func showEmpty() {
        guard rows.isEmpty, let empty else {
            words?.removeFromSuperview()
            words = nil
            return
        }
        guard words == nil else { return }
        let made = empty()
        made.translatesAutoresizingMaskIntoConstraints = false
        scroll.addSubview(made)
        NSLayoutConstraint.activate([
            made.centerXAnchor.constraint(equalTo: scroll.centerXAnchor),
            made.centerYAnchor.constraint(equalTo: scroll.centerYAnchor),
            made.widthAnchor.constraint(lessThanOrEqualTo: scroll.widthAnchor, constant: -40),
        ])
        words = made
    }

    @objc private func resized() {
        let width = scroll.frame.width
        guard width > 0 else { return }
        let next = Set(columns.filter { $0.fromWidth > width }.map(\.title))
        guard next != hidden else { return }
        let isFirst = hidden == nil
        hidden = next
        for column in columns {
            guard let made = table.tableColumn(withIdentifier: .init(column.title)) else { continue }
            made.isHidden = next.contains(column.title)
            // Another set of columns shares the width anew. The first one has the widths of the person.
            if !isFirst { made.width = column.width }
        }
        table.sizeToFit()
    }

    @objc private func scrolled() {
        let visible = table.rows(in: table.visibleRect)
        if !rows.isEmpty, visible.location + visible.length > rows.count - 20 { onEnd() }
    }

    func numberOfRows(in tableView: NSTableView) -> Int { rows.count }

    func tableView(_ tableView: NSTableView, viewFor column: NSTableColumn?, row: Int) -> NSView? {
        guard rows.indices.contains(row), let column else { return nil }
        return cell(rows[row], column.identifier.rawValue, tableView)
    }

    func tableViewSelectionDidChange(_ notification: Notification) {
        // The selection moves with its row. Only the person chooses another one.
        guard !isUpdating else { return }
        let id = rows.indices.contains(table.selectedRow) ? rows[table.selectedRow].id : nil
        guard id != chosen else { return }
        (chosen, wanted) = (id, nil)
        onChoose(id)
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        guard rows.indices.contains(table.clickedRow) else { return }
        self.menu(rows[table.clickedRow]).forEach(menu.addItem)
    }
}
