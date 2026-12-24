import AppKit

/// What an app says about itself so that a new build of it can take over in the running process. Only a
/// live build has this file, so the app keeps its part in one more file of its own:
///
///     @_cdecl("stitch_live_app")
///     public func stitchLiveApp() -> UnsafeMutableRawPointer { StitchLiveBuild.make { AppDelegate() } }
///
///     extension AppDelegate: StitchLiveApp { … }
///
/// The two builds share no type, also when the names are the same. So only plain values and objects of
/// macOS may go across: text, numbers, a window, the item of the menu bar.
@MainActor
protocol StitchLiveApp: AnyObject {
    /// What macOS tells about the app. The first build gets `applicationDidFinishLaunching`, a later one
    /// `begin(after:)` instead.
    var delegate: any NSApplicationDelegate { get }
    /// What the person looks at: the section, the filter, the selection, the place in a list.
    var place: [String: Any] { get }
    /// The person is in the middle of something only the app knows, such as an open panel of the menu
    /// bar. A pressed button, a word that is being typed and an open sheet are waited for anyway.
    var isBusy: Bool { get }
    /// Reads what will be shown, while the former build is still on screen. It must not announce
    /// anything that waited already.
    func warm(for place: [String: Any]) async
    /// Ends connections and timers and gives the window and the item of the menu bar away. The window
    /// keeps its content until the next build puts its own there.
    func leave() -> [String: Any]
    /// Takes over what the former build has left.
    func begin(after left: [String: Any])
    /// The program was started to answer one question and not to be the app: starts the answer, which
    /// ends the process, and says `true`.
    func answersOnly() -> Bool
}

extension StitchLiveApp {
    var isBusy: Bool { false }
    func warm(for place: [String: Any]) async {}
    func answersOnly() -> Bool { false }
}

extension StitchLiveApp where Self: NSApplicationDelegate {
    var delegate: any NSApplicationDelegate { self }
}

/// One loaded build of the app, as the host sees it.
@MainActor
final class StitchLiveBuild: NSObject {
    private let app: any StitchLiveApp

    private init(_ app: any StitchLiveApp) { self.app = app }

    /// For the function `stitch_live_app`, by which the host finds the app in the library.
    nonisolated static func make(_ app: @MainActor () -> any StitchLiveApp) -> UnsafeMutableRawPointer {
        let made = MainActor.assumeIsolated {
            UInt(bitPattern: Unmanaged.passRetained(StitchLiveBuild(app())).toOpaque())
        }
        guard let pointer = UnsafeMutableRawPointer(bitPattern: made) else { fatalError("no build") }
        return pointer
    }

    /// Answers nil when this process is not the app.
    @objc func beginFirst() -> NSObject? {
        if app.answersOnly() { return nil }
        NSApp.delegate = app.delegate
        return self
    }

    /// Takes over when it has something to show and the person is not in the middle of something.
    @objc(beginAfter:done:) func begin(after former: NSObject, done: @escaping () -> Void) {
        Task {
            await app.warm(for: Self.ask(former, #selector(livePlace)))
            while !Self.isQuiet || Self.ask(former, #selector(liveState))["isBusy"] as? Bool == true {
                try? await Task.sleep(for: .milliseconds(100))
            }
            let left = Self.ask(former, #selector(liveLeave))
            NSApp.delegate = app.delegate
            app.begin(after: left)
            done()
        }
    }

    @objc func livePlace() -> NSDictionary { app.place as NSDictionary }
    @objc func liveState() -> NSDictionary { ["isBusy": app.isBusy] }
    @objc func liveLeave() -> NSDictionary { app.leave() as NSDictionary }

    private static func ask(_ former: NSObject, _ question: Selector) -> [String: Any] {
        former.perform(question)?.takeUnretainedValue() as? [String: Any] ?? [:]
    }

    /// No button is pressed, no sheet or dialog is open, and the last key was a moment ago.
    static var isQuiet: Bool {
        guard NSEvent.pressedMouseButtons == 0, NSApp.modalWindow == nil,
            !NSApp.windows.contains(where: { $0.attachedSheet != nil })
        else { return false }
        return !NSApp.isActive
            || CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: .keyDown) > 1.2
    }
}
