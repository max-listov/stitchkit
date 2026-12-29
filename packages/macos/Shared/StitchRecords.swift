import Foundation
import Observation

/// A line of a journal, such as a call that an agent made. A newer one has a higher number.
nonisolated protocol StitchRecord: Identifiable, Equatable where ID == Int64 {
    /// Milliseconds since 1970.
    var at: Int64 { get }
    /// Its result is still to come.
    var isRunning: Bool { get }
}

/// The pages of a journal that a window shows, from new to old. The filter stays with the service: the app
/// asks with its own words in `read`, and says `reload` when they change.
///
///     records = StitchRecords { before in
///         let page = try await client.activity.list(input: query(before: before))
///         return .init(records: page.entries, total: page.total, next: page.nextBefore)
///     }
@MainActor @Observable
final class StitchRecords<Record: StitchRecord> {
    struct Page {
        var records: [Record]
        /// How many there are in all.
        var total: Int64
        /// Where the next older page begins. nil: there is none.
        var next: Int64?
    }

    private(set) var records: [Record] = [] { didSet { findSelected() } }
    private(set) var total: Int64 = 0
    private(set) var isLoading = false
    /// Why the last page did not come.
    private(set) var failure: (any Error)?
    var selection: Int64? { didSet { findSelected() } }
    private(set) var selected: Record?
    private var next: Int64?
    var hasMore: Bool { next != nil }

    @ObservationIgnored private let read: @MainActor (_ before: Int64?) async throws -> Page
    @ObservationIgnored private var task: Task<Void, Never>?
    @ObservationIgnored private var refresh: Task<Void, Never>?
    @ObservationIgnored private var wanted: Int64?
    /// Something changed after the newest page was asked for.
    @ObservationIgnored private var hasNews = false
    /// So many pages are read for one record that is asked for.
    @ObservationIgnored private let reachable = 50

    init(read: @escaping @MainActor (_ before: Int64?) async throws -> Page) { self.read = read }

    private func findSelected() {
        let found = selection.flatMap { id in records.first { $0.id == id } }
        if found != selected { selected = found }
    }

    /// From the newest page on. Give a search a moment, so that not every letter asks.
    func reload(after delay: Duration = .zero) {
        task?.cancel()
        refresh?.cancel()
        refresh = nil
        load { [self] in
            if delay > .zero { try await Task.sleep(for: delay) }
            hasNews = false
            let page = try await read(nil)
            try Task.checkCancellation()
            (records, total, next, failure) = (page.records, page.total, page.next, nil)
            if let wanted, wanted == selection { try await reach(wanted) }
            wanted = nil
            if let selection, !records.contains(where: { $0.id == selection }) { self.selection = nil }
        }
    }

    /// Selects a record that something outside names, such as a notice. When it is not loaded, `widen` takes
    /// away the filters that can hide it, and older pages are read until it is there.
    func reveal(_ id: Int64?, widen: () -> Void) {
        selection = id
        guard let id, selected == nil else { return }
        wanted = id
        widen()
        reload()
    }

    func loadMore() {
        guard !isLoading, let next else { return }
        load { [self] in
            let page = try await read(next)
            try Task.checkCancellation()
            append(page)
        }
    }

    /// Reads older pages until this record is there, for a build that takes over the place in the list.
    func load(through id: Int64) async {
        while isLoading, let task { await task.value }
        load { [self] in try await reach(id) }
        await task?.value
    }

    /// Asks for the newest page after the service said that something changed.
    func follow() {
        hasNews = true
        catchUp()
    }

    private func catchUp() {
        // A steady stream of changes must not put it off forever.
        guard hasNews, !isLoading, refresh == nil else { return }
        refresh = Task {
            try? await Task.sleep(for: .milliseconds(120))
            guard !Task.isCancelled else { return }
            hasNews = false
            let page = try? await read(nil)
            guard !Task.isCancelled else { return }
            refresh = nil
            if let page { take(page) }
            catchUp()
        }
    }

    /// Puts the newest page over what is there.
    func take(_ page: Page) {
        // More new ones than a page holds: between them and the old ones would be a gap.
        if let oldest = page.records.last, let newest = records.first, oldest.id > newest.id {
            (records, next) = (page.records, page.next)
        } else {
            records = Self.merge(page.records, into: records)
            if records.count <= page.records.count { next = page.next }
        }
        (total, failure) = (page.total, nil)
    }

    /// Lets go of everything, for a window that is closed.
    func clear() {
        task?.cancel()
        refresh?.cancel()
        (refresh, wanted, next, selection, records, total) = (nil, nil, nil, nil, [], 0)
        (failure, isLoading, hasNews) = (nil, false, false)
    }

    /// Both are ordered from new to old. A newer copy of a record takes the place of the old one.
    nonisolated static func merge(_ page: [Record], into records: [Record]) -> [Record] {
        let fresh = Set(page.map(\.id))
        return (page + records.filter { !fresh.contains($0.id) }).sorted { $0.id > $1.id }
    }

    private func append(_ page: Page) {
        records = Self.merge(page.records, into: records)
        next = page.next
    }

    private func reach(_ id: Int64) async throws {
        for _ in 0..<reachable {
            guard let before = next, let oldest = records.last?.id, oldest > id else { return }
            let page = try await read(before)
            try Task.checkCancellation()
            append(page)
        }
    }

    /// One at a time. A load that another one replaced says nothing any more.
    private func load(_ work: @escaping @MainActor () async throws -> Void) {
        isLoading = true
        task = Task {
            do { try await work() } catch { if !Task.isCancelled { failure = error } }
            guard !Task.isCancelled else { return }
            isLoading = false
            catchUp()
        }
    }
}

/// What the person has already looked at, for a short list with a Clear button. The journal keeps it all.
nonisolated struct StitchCleared: Codable, Equatable, Sendable {
    private let through: Int64
    private let at: Int64
    /// These went on at that moment. Their result is still news.
    private let running: Set<Int64>

    /// nil: there is nothing to clear.
    init?(_ records: [some StitchRecord]) {
        guard let newest = records.max(by: { $0.id < $1.id }) else { return nil }
        through = newest.id
        at = records.map(\.at).max() ?? newest.at
        running = Set(records.filter(\.isRunning).map(\.id))
    }

    /// A new journal starts its numbers again, so a number alone does not prove that a record is old.
    func hides(_ record: some StitchRecord) -> Bool {
        record.id <= through && record.at <= at && !running.contains(record.id)
    }

    init?(from defaults: UserDefaults, key: String) {
        guard let data = defaults.data(forKey: key),
            let saved = try? JSONDecoder().decode(Self.self, from: data)
        else { return nil }
        self = saved
    }
    func save(to defaults: UserDefaults, key: String) {
        defaults.set(try? JSONEncoder().encode(self), forKey: key)
    }
}
