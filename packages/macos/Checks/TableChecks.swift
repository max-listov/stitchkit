import AppKit

/// The table in a window behind all others.
extension ShellCheck {
    static func table() {
        var (chosen, ends, drawn) = ([Int64?](), 0, [Int64]())
        let columns: [StitchColumn] = [
            .init(title: "Time", width: 80, isFixed: true), .init(title: "What", width: 200),
            .init(title: "Who", width: 100, fromWidth: 500),
        ]
        let list = StitchTable<Line>(name: nil, columns: columns) { line, column, _ in
            if column == "What" { drawn.append(line.id) }
            return NSTextField(labelWithString: "\(line.id)")
        }
        list.onChoose = { chosen.append($0) }
        list.onEnd = { ends += 1 }
        list.menu = { line in [.stitch("Copy \(line.id)") {}] }
        list.empty = { NSTextField(labelWithString: "Nothing yet") }
        func words() -> [String] {
            list.scroll.subviews.compactMap { ($0 as? NSTextField)?.stringValue }
        }
        expect(words() == ["Nothing yet"], "words in place of the rows")
        let window = NSWindow(
            contentRect: .init(x: 200, y: 300, width: 400, height: 300), styleMask: [.titled, .resizable],
            backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = list.scroll
        window.stitchFollowViewer()
        window.orderBack(nil)
        list.show((1...100).reversed().map { Line(id: $0) })
        window.layoutIfNeeded()
        settle()
        expect(words().isEmpty && list.table.numberOfRows == 100, "the rows")
        func isHidden(_ title: String) -> Bool? {
            list.table.tableColumn(withIdentifier: .init(title))?.isHidden
        }
        expect(isHidden("Who") == true && isHidden("What") == false, "a narrow table has fewer columns")
        window.setContentSize(NSSize(width: 700, height: 300))
        settle()
        expect(isHidden("Who") == false, "and a wide one has all")

        moving(list, in: window)
        list.reveal(80)
        expect(list.table.selectedRow == 20 && chosen.isEmpty, "the app chose, so nobody is told")
        settle()
        let reading = list.table.stitchReading { list.rows[$0].id }
        drawn = []
        list.show((1...103).reversed().map { Line(id: $0, word: $0 == 80 ? "new" : "") })
        settle()
        let after = list.table.stitchReading { list.rows[$0].id }
        expect(
            reading != nil && NSTableView.stitchRow(of: after) as Int64? == NSTableView.stitchRow(of: reading),
            "new rows above leave what is read: \(String(describing: reading)) \(String(describing: after))")
        expect(list.table.selectedRow == 23 && chosen.isEmpty, "the selection goes with its row")
        expect(drawn.contains(80) && !drawn.contains(81), "only what is different is drawn: \(drawn)")

        drawn = []
        NotificationCenter.default.post(name: .NSCalendarDayChanged, object: nil)
        settle()
        expect(drawn.count > 3, "a new day draws the times again: \(drawn.count)")

        list.table.selectRowIndexes([24], byExtendingSelection: false)
        expect(chosen == [79], "the person chose: \(chosen)")
        ends = 0
        list.table.scrollRowToVisible(102)
        settle()
        expect(ends > 0, "the end comes near")
        list.show([])
        expect(words() == ["Nothing yet"] && list.table.numberOfRows == 0, "empty again")
        window.close()
    }

    /// Only who asks for a row moves the list to it.
    private static func moving(_ list: StitchTable<Line>, in window: NSWindow) {
        let rows = list.rows
        func place(_ list: StitchTable<Line>) -> CGFloat { list.scroll.contentView.bounds.minY }
        func sees(_ row: Int) -> Bool { list.table.rows(in: list.table.visibleRect).contains(row) }
        let top = place(list)
        for id in [Int64(99), 60] {
            list.choose(id)
            settle()
            expect(list.table.selectedRow == 100 - Int(id) && place(list) == top, "a choice moves nobody")
        }
        // The next build of the app has the selection before it has the rows.
        let next = StitchTable<Line>(name: nil, columns: [.init(title: "What", width: 200)]) { line, _, _ in
            NSTextField(labelWithString: "\(line.id)")
        }
        next.choose(60)
        window.contentView = next.scroll
        next.show(rows)
        window.layoutIfNeeded()
        settle()
        let isAtTop = next.table.rows(in: next.table.visibleRect).contains(0)
        expect(next.table.selectedRow == 40 && isAtTop, "a list at its top stays there: \(place(next))")
        window.contentView = list.scroll
        settle()

        list.reveal(200)
        list.choose(99)
        list.show(rows + [Line(id: 200)])
        settle()
        expect(place(list) == top, "who chose another row meanwhile is left there: \(place(list))")
        list.reveal(201)
        list.show(rows + [Line(id: 200), Line(id: 201)])
        settle()
        expect(list.table.selectedRow == 101 && sees(101), "a row that was asked for before it was loaded")
        list.show(rows)
    }
}
