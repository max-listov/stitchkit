import AppKit

// The place in a list, as plain values. It is kept while rows come in above it, and one build of the app can
// hand it to the next.

extension NSTableView {
    /// The row at the upper edge and how far it is scrolled past it. `id` names the row in both builds: a
    /// number or a text, and no type of the app's own. A list that stands at its top has none, so it goes
    /// on showing what is new.
    func stitchReading<ID>(_ id: (Int) -> ID?) -> [String: Any]? {
        guard let clip = enclosingScrollView?.contentView else { return nil }
        let edge = clip.bounds.minY + clip.contentInsets.top
        let row = row(at: NSPoint(x: 1, y: edge))
        guard edge > 1, row >= 0, let name = id(row) else { return nil }
        return ["row": name, "offset": Double(edge - rect(ofRow: row).minY)]
    }

    /// The name of the row in a reading, for an app that first has to load the page where that row is.
    static func stitchRow<ID>(of reading: [String: Any]?) -> ID? { reading?["row"] as? ID }

    /// Stands where the reading was taken. A row that is not there any more changes nothing.
    func stitchResume<ID>(_ reading: [String: Any]?, _ row: (ID) -> Int?) {
        guard let name: ID = Self.stitchRow(of: reading), let offset = reading?["offset"] as? Double,
            let row = row(name), (0..<numberOfRows).contains(row), let scroll = enclosingScrollView
        else { return }
        let clip = scroll.contentView
        let y = rect(ofRow: row).minY + offset - clip.contentInsets.top
        clip.scroll(to: NSPoint(x: clip.bounds.minX, y: y))
        scroll.reflectScrolledClipView(clip)
    }
}

extension NSWindow {
    /// How far every list of the window is scrolled, for pages of SwiftUI, which name no rows.
    var stitchScrolled: [Double] { stitchLists.map { Double($0.contentView.bounds.minY) } }

    /// Scrolls there. A page grows while its content arrives, so its place can be there only later.
    func stitchScroll(to places: [Double]) async {
        guard places.contains(where: { $0 > 0 }) else { return }
        await stitchSettle(atMost: .seconds(2)) {
            let lists = stitchLists
            guard lists.count == places.count else { return false }
            for (list, place) in zip(lists, places) where abs(list.contentView.bounds.minY - place) > 1 {
                list.contentView.scroll(to: NSPoint(x: list.contentView.bounds.minX, y: place))
                list.reflectScrolledClipView(list.contentView)
            }
            return zip(lists, places).allSatisfy { abs($0.contentView.bounds.minY - $1) <= 1 }
        }
    }

    private var stitchLists: [NSScrollView] {
        func inside(_ view: NSView) -> [NSScrollView] {
            view.subviews.flatMap { ($0 as? NSScrollView).map { [$0] } ?? inside($0) }
        }
        return contentView.map(inside) ?? []
    }
}
