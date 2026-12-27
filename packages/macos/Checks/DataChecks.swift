import AppKit

/// What an app does with the data of its service. Only `table` and `access` need a window.
extension ShellCheck {
    static func data() {
        group("records", records)
        group("cleared", cleared)
        group("work", work)
        group("feed", feed)
        group("table", table)
        group("access", access)
    }

    struct Line: StitchRecord {
        var id: Int64
        var at: Int64 = 0
        var isRunning = false
        var word = ""
    }

    /// Stands for the service: a journal that is asked for three lines at a time.
    @MainActor
    final class Journal {
        var lines: [Line]
        var asked = 0
        var refuses = false
        init(_ ids: ClosedRange<Int64>) { lines = ids.reversed().map { Line(id: $0) } }

        func page(_ before: Int64?) async throws -> StitchRecords<Line>.Page {
            asked += 1
            if refuses { throw StitchProgram.Refusal(reason: "No.") }
            let rest = lines.filter { line in before.map { line.id < $0 } ?? true }
            let page = Array(rest.prefix(3))
            return .init(
                records: page, total: Int64(lines.count), next: rest.count > 3 ? page.last?.id : nil)
        }
    }

    // MARK: Records

    private static func records() {
        let journal = Journal(1...10)
        let list = StitchRecords<Line> { try await journal.page($0) }
        func ids() -> [Int64] { list.records.map(\.id) }
        complete {
            list.reload()
            expect(list.isLoading, "it says that it loads")
            await stitchSettle { !list.isLoading }
            expect(ids() == [10, 9, 8] && list.total == 10 && list.hasMore, "the newest page: \(ids())")
            list.loadMore()
            list.loadMore()
            await stitchSettle { !list.isLoading }
            expect(ids() == [10, 9, 8, 7, 6, 5] && journal.asked == 2, "one page more: \(ids())")

            // A new one comes, and an old one changes.
            journal.lines.insert(Line(id: 11), at: 0)
            journal.lines[1].word = "done"
            list.selection = 10
            list.follow()
            list.follow()
            await stitchSettle { list.total == 11 }
            expect(ids() == [11, 10, 9, 8, 7, 6, 5] && journal.asked == 3, "asked once: \(ids())")
            expect(list.selected?.word == "done", "the newer copy is shown")
            journal.lines = (1...30).reversed().map { Line(id: $0) }
            list.follow()
            await stitchSettle { list.total == 30 }
            expect(ids() == [30, 29, 28] && list.hasMore, "no gap between new and old: \(ids())")

            // It changes once more while a page is on its way.
            list.loadMore()
            journal.lines.insert(Line(id: 31), at: 0)
            list.follow()
            await stitchSettle { list.total == 31 }
            expect(ids().first == 31, "news during a load are not lost: \(ids())")
            journal.lines.removeFirst()
            list.reload()

            var widened = 0
            list.reveal(20) { widened += 1 }
            await stitchSettle { !list.isLoading }
            expect(widened == 1 && list.selected?.id == 20 && ids().last == 19, "read until it is there: \(ids())")
            list.reveal(25) { widened += 1 }
            expect(widened == 1 && list.selected?.id == 25 && !list.isLoading, "it is there already")
            await list.load(through: 5)
            expect(ids().last == 4 && !list.isLoading, "the place of the build before: \(ids())")

            journal.refuses = true
            list.reload()
            list.reload(after: .milliseconds(30))
            await stitchSettle { !list.isLoading }
            expect(list.failure?.localizedDescription == "No." && ids().first == 30, "a refusal keeps the list")
            journal.refuses = false
            let before = journal.asked
            for _ in 0..<5 { list.reload(after: .milliseconds(30)) }
            await stitchSettle { !list.isLoading }
            expect(journal.asked == before + 1 && list.failure == nil, "only the last letter asks")
            expect(list.selection == nil, "a record that is not in the list is not selected")
            list.reload()
            list.clear()
            try? await Task.sleep(for: .milliseconds(60))
            expect(ids().isEmpty && !list.isLoading, "a closed window gets nothing late")
        }
    }

    private static func cleared() {
        let name = "com.stitchkit.check.cleared"
        guard let defaults = UserDefaults(suiteName: name) else { return expect(false, "settings") }
        defer { defaults.removePersistentDomain(forName: name) }
        let list = [Line(id: 3, at: 30, isRunning: true), Line(id: 2, at: 20)]
        guard let seen = StitchCleared(list) else { return expect(false, "a list can be cleared") }
        expect(seen.hides(list[1]) && !seen.hides(Line(id: 3, at: 30)), "one that went on still tells its result")
        expect(!seen.hides(Line(id: 4, at: 40)) && !seen.hides(Line(id: 1, at: 90)), "a new one, a new journal")
        expect(StitchCleared([Line]()) == nil, "nothing to clear")
        seen.save(to: defaults, key: "panel")
        expect(StitchCleared(from: defaults, key: "panel") == seen, "kept")
        expect(StitchCleared(from: defaults, key: "other") == nil, "under its key")
        // What an app saved before it took this part.
        defaults.set(Data(#"{"through":2,"at":20,"running":[]}"#.utf8), forKey: "panel")
        expect(StitchCleared(from: defaults, key: "panel")?.hides(list[1]) == true, "from an earlier version")
    }

    // MARK: Work

    private static func work() {
        let work = StitchWork { "Sorry: \($0.localizedDescription)" }
        var (ran, ended) = (0, 0)
        complete {
            for _ in 0..<2 { work.run({ ran += 1 }, then: { ended += 1 }) }
            expect(work.isRunning, "it goes on")
            await stitchSettle { !work.isRunning }
            expect(ran == 1 && ended == 1 && work.failure == nil, "once: \(ran) \(ended)")
            work.run({ throw StitchProgram.Refusal(reason: "no.") }, then: { ended += 1 })
            await stitchSettle { !work.isRunning }
            expect(work.failure == "Sorry: no." && ended == 1, "why not: \(work.failure ?? "")")
            work.run { throw CancellationError() }
            expect(work.failure == nil, "a new start forgets it")
            await stitchSettle { !work.isRunning }
            expect(work.failure == nil, "a person who said no knows it")
            work.run({ try? await Task.sleep(for: .seconds(5)) }, then: { ended += 1 })
            await Task.yield()
            work.cancel()
            await stitchSettle { !work.isRunning }
            expect(!work.isRunning && ended == 1, "nobody waits for it any more")

            // Made before the app says how it speaks, as the state of a view can be.
            let plain = StitchWork()
            let usual = StitchWork.words
            defer { StitchWork.words = usual }
            for (words, said) in [(usual, "no."), ({ _ in "The app is sorry." }, "The app is sorry.")] {
                StitchWork.words = words
                for work in [plain, work] { work.run { throw StitchProgram.Refusal(reason: "no.") } }
                await stitchSettle { !plain.isRunning && !work.isRunning }
                expect(plain.failure == said, "the words of the app: \(plain.failure ?? "")")
                expect(work.failure == "Sorry: no.", "its own words stay: \(work.failure ?? "")")
            }
        }
    }

    // MARK: Feed

    private static func feed() {
        let system = NotificationCenter()
        var (opened, losses, isDown) = (0, [String](), true)
        let feed = StitchFeed(
            lost: { losses.append($0.localizedDescription) }, system: system, first: .milliseconds(40)
        ) {
            opened += 1
            if isDown { throw StitchProgram.Refusal(reason: "down") }
            try await Task.sleep(for: .seconds(60))
        }
        complete {
            expect(!feed.isFollowing && opened == 0, "nothing before the start")
            feed.start()
            await stitchSettle { losses.count == 1 }
            isDown = false
            await stitchSettle { opened == 2 }
            expect(losses == ["down"] && opened == 2, "again by itself: \(losses) \(opened)")
            system.post(name: NSWorkspace.didWakeNotification, object: nil)
            await stitchSettle { opened == 3 }
            expect(opened == 3 && losses.count == 1, "a new line after sleep, and that is no loss: \(opened)")
            feed.stop()
            system.post(name: NSWorkspace.didWakeNotification, object: nil)
            try? await Task.sleep(for: .milliseconds(120))
            expect(opened == 3 && !feed.isFollowing && losses.count == 1, "the end: \(opened)")

            // The address changed, and the line itself finds out.
            var (lines, anew) = (0, [Bool]())
            var again: StitchFeed?
            again = StitchFeed(system: system, first: .seconds(30)) {
                lines += 1
                guard lines == 1 else { return try await Task.sleep(for: .seconds(60)) }
                again?.start()
                anew.append(Task.isCancelled)
            }
            again?.start()
            await stitchSettle { lines == 2 }
            try? await Task.sleep(for: .milliseconds(80))
            expect(lines == 2 && anew == [true], "anew from inside, without the pause: \(lines) \(anew)")
            again?.stop()
            again = nil

            var ended = false
            var other: StitchFeed? = StitchFeed(system: system) {
                do { try await Task.sleep(for: .seconds(60)) } catch { ended = true }
            }
            other?.start()
            try? await Task.sleep(for: .milliseconds(40))
            other = nil
            await stitchSettle { ended }
            expect(ended && other == nil, "it ends with its owner")
        }
    }
}
