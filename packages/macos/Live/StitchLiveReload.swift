import AppKit
import Darwin
import Observation

/// Takes new code into the running app during development, and hands its place to the next one when
/// the code needs a new start. `runMacosAppLive` of `stitchkit/service-host/macos` is the other side.
///
///     #if STITCH_LIVE
///     StitchLiveReload.shared.start(save: { model.place }, restore: { model.place = $0 })
///     #endif
///
/// This file is only in a live build, and so is the condition.
@MainActor @Observable
final class StitchLiveReload {
    static let shared = StitchLiveReload()

    /// Every view reads this in a live build, so a new body is drawn at once.
    private(set) var generation = 0

    @ObservationIgnored private var descriptor: Int32 = -1
    @ObservationIgnored private var source: DispatchSourceRead?
    @ObservationIgnored private var received = Data()
    @ObservationIgnored private var save: () -> Data? = { nil }
    @ObservationIgnored private var frames: [String: String] = [:]
    @ObservationIgnored private var notices: NSPanel?
    @ObservationIgnored private var watches: [NSObjectProtocol] = []

    private init() {}

    /// Starts listening. Call it once, before the first window opens.
    func start() { listen { nil } restore: { _ in } }

    /// The same, for an app with a place of its own, such as an open section: `save` is asked before
    /// a new start, and `restore` gets the answer after it. Windows need neither.
    func start<Place: Codable>(save: @escaping () -> Place, restore: (Place) -> Void) {
        listen {
            try? JSONEncoder().encode(save())
        } restore: { data in
            if let place = try? JSONDecoder().decode(Place.self, from: data) { restore(place) }
        }
    }

    // MARK: - The line to the other side

    private struct Order: Decodable {
        var state: Kept?
        var load: String?
        var problem: String?
        var leave: Bool?
    }

    private struct Kept: Codable {
        var frames: [String: String] = [:]
        var wasActive = false
        var place: Data?
    }

    private struct Hello: Encodable { var pid: Int32 }
    private struct Loaded: Encodable {
        var loaded: Bool
        var reason: String?
    }
    private struct Farewell: Encodable {
        var state: Kept
        var windows: Int
    }

    private func listen(save: @escaping () -> Data?, restore: (Data) -> Void) {
        guard descriptor < 0,
            let path = ProcessInfo.processInfo.environment["STITCH_LIVE_SOCKET"],
            let connected = Self.connect(to: path)
        else { return }
        descriptor = connected
        self.save = save
        send(Hello(pid: getpid()))
        // The answer is waited for, so that the first window already opens in its place.
        while !received.contains(0x0A) { guard read() else { return leaveAlone() } }
        for order in orders() {
            guard let kept = order.state else { continue }
            if let place = kept.place { restore(place) }
            putBack(kept)
        }
        let source = DispatchSource.makeReadSource(fileDescriptor: connected, queue: .main)
        source.setEventHandler { [weak self] in
            MainActor.assumeIsolated {
                guard let self else { return }
                guard self.read() else { return self.end() }
                self.orders().forEach(self.follow)
            }
        }
        source.resume()
        self.source = source
    }

    private func leaveAlone() {
        close(descriptor)
        descriptor = -1
    }

    private func follow(_ order: Order) {
        if let library = order.load { load(library) } else if order.leave == true { leave() } else { show(order.problem) }
    }

    private func load(_ library: String) {
        guard dlopen(library, RTLD_NOW | RTLD_LOCAL) != nil else {
            return send(Loaded(loaded: false, reason: dlerror().map { String(cString: $0) }))
        }
        generation += 1
        send(Loaded(loaded: true))
    }

    /// Tells the next app where this one stood, and ends. An app of the menu bar would answer an
    /// ordinary Quit by staying there.
    private func leave() {
        var kept = Kept(wasActive: NSApp.isActive, place: save())
        for window in Self.windows { kept.frames[window.title] = window.frameDescriptor }
        send(Farewell(state: kept, windows: kept.frames.count))
        end()
    }

    private func end() {
        NSApp.delegate?.applicationWillTerminate?(
            Notification(name: NSApplication.willTerminateNotification, object: NSApp))
        exit(0)
    }

    // MARK: - The place on the screen

    private static var windows: [NSWindow] {
        NSApp.windows.filter { $0.isVisible && $0.styleMask.contains(.titled) && !($0 is NSPanel) }
    }

    private func putBack(_ kept: Kept) {
        frames = kept.frames
        let center = NotificationCenter.default
        watches.append(
            center.addObserver(forName: NSWindow.didUpdateNotification, object: nil, queue: .main) {
                [weak self] note in
                // The notice is posted on the main thread, which the type of the block does not say.
                nonisolated(unsafe) let object = note.object
                MainActor.assumeIsolated {
                    guard let self, let window = object as? NSWindow, window.isVisible,
                        let frame = self.frames.removeValue(forKey: window.title)
                    else { return }
                    window.setFrame(from: frame)
                }
            })
        // The person is typing somewhere else: a window that opens must not take the keyboard.
        guard !kept.frames.isEmpty, !kept.wasActive,
            let front = NSWorkspace.shared.frontmostApplication, front != .current
        else { return }
        let started = Date.now
        watches.append(
            center.addObserver(
                forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main
            ) { _ in
                MainActor.assumeIsolated {
                    guard Date.now.timeIntervalSince(started) < 3 else { return }
                    NSApp.yieldActivation(to: front)
                    front.activate(from: .current)
                }
            })
    }

    // MARK: - A build that failed

    private func show(_ problem: String?) {
        guard let problem else {
            notices?.close()
            notices = nil
            return
        }
        let panel = notices ?? Self.makeNotices()
        if let text = (panel.contentView as? NSScrollView)?.documentView as? NSTextView {
            text.string = problem
        }
        if notices == nil {
            notices = panel
            if let window = Self.windows.first {
                panel.setFrameTopLeftPoint(.init(x: window.frame.minX + 24, y: window.frame.maxY - 48))
            } else {
                panel.center()
            }
        }
        panel.orderFrontRegardless()
    }

    private static func makeNotices() -> NSPanel {
        let panel = NSPanel(
            contentRect: .init(x: 0, y: 0, width: 640, height: 220),
            styleMask: [.titled, .closable, .resizable, .utilityWindow, .nonactivatingPanel],
            backing: .buffered, defer: false)
        panel.title = "The build failed"
        panel.isReleasedWhenClosed = false
        panel.hidesOnDeactivate = false
        panel.level = .floating
        let scroll = NSTextView.scrollableTextView()
        if let text = scroll.documentView as? NSTextView {
            text.isEditable = false
            text.font = .monospacedSystemFont(ofSize: 11, weight: .regular)
        }
        panel.contentView = scroll
        return panel
    }

    // MARK: - The socket

    private static func connect(to path: String) -> Int32? {
        let made = socket(AF_UNIX, SOCK_STREAM, 0)
        guard made >= 0 else { return nil }
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        let bytes = Array(path.utf8)
        guard bytes.count < MemoryLayout.size(ofValue: address.sun_path) else { return nil }
        withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: bytes) }
        let size = socklen_t(MemoryLayout<sockaddr_un>.size)
        let result = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.connect(made, $0, size) }
        }
        guard result == 0 else {
            close(made)
            return nil
        }
        return made
    }

    /// Reads what is there; `false` when the other side is gone.
    private func read() -> Bool {
        var buffer = [UInt8](repeating: 0, count: 65_536)
        let count = Darwin.read(descriptor, &buffer, buffer.count)
        guard count > 0 else { return count < 0 && errno == EINTR }
        received.append(contentsOf: buffer[..<count])
        return true
    }

    private func orders() -> [Order] {
        var found: [Order] = []
        while let end = received.firstIndex(of: 0x0A) {
            let line = received[received.startIndex..<end]
            if let order = try? JSONDecoder().decode(Order.self, from: line) { found.append(order) }
            received = Data(received[received.index(after: end)...])
        }
        return found
    }

    private func send(_ answer: some Encodable) {
        guard var line = try? JSONEncoder().encode(answer) else { return }
        line.append(0x0A)
        line.withUnsafeBytes { bytes in
            var sent = 0
            while sent < bytes.count {
                let count = Darwin.write(descriptor, bytes.baseAddress! + sent, bytes.count - sent)
                if count < 0, errno == EINTR { continue }
                guard count > 0 else { return }
                sent += count
            }
        }
    }
}
