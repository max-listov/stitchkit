import AVFoundation
import AppKit
import Observation
import ScreenCaptureKit

/// Something that macOS gives an app only when the person allows it. The app asks for it at the moment when
/// it is needed, and the person never has to look for the place in System Settings:
///
///     let control = StitchAccess(.accessibility, why: "It brings the window of an agent to the front.")
///     if await control.ask() { bringToFront(window) }
@MainActor @Observable
final class StitchAccess {
    enum Kind: CaseIterable {
        /// To move the windows of other apps and press their keys.
        case accessibility
        case screen
        case microphone
        case camera
    }

    enum State: Equatable {
        case on
        /// macOS asks the person itself, once. Only the microphone and the camera have this.
        case notAsked
        /// Only the person can turn it on, in System Settings.
        case off
        /// Whoever manages this Mac does not allow it.
        case forbidden
    }

    /// What it needs from macOS. A check hands over its own.
    @MainActor
    struct System {
        /// Asks nobody.
        var state: @MainActor (Kind) -> State = StitchAccess.read
        /// The question of macOS itself.
        var question: @MainActor (Kind) async -> Bool = StitchAccess.question
        /// Puts the app into the list of System Settings, where it is not yet.
        var enlist: @MainActor (Kind) -> Void = { if $0 == .screen { CGRequestScreenCaptureAccess() } }
        /// Whether it was given since the app started. Asked only while the person is in System Settings.
        var isGiven: @MainActor (Kind) async -> Bool = StitchAccess.isGiven
        var settings: @MainActor () -> StitchSettingsWindow? = StitchSettingsWindow.find
        var open: @MainActor (Kind) -> Void = { StitchSettingsWindow.open($0.pane) }
        var quit: @MainActor () -> Void = StitchSettingsWindow.quit
        /// How long the words about the restart stay, which macOS offers after the screen was allowed.
        var restartStays: Duration = .seconds(8)
    }

    /// The words of the bar, for an app in another language.
    @MainActor
    struct Words {
        var drag = "Drag \(StitchApp.name) into the list above, or turn it on there"
        var turnOn = "Turn on \(StitchApp.name) in the list above"
        /// The list below this one, near the bar, is only about sound.
        var turnOnFirst = "Turn on \(StitchApp.name) in the upper list"
        var restart = "Done. Let macOS open \(StitchApp.name) again"
        var back = "Back to \(StitchApp.name)"
    }
    static var words = Words()

    let kind: Kind
    /// As it was read last. The person can also change it in System Settings, so it is read again when the
    /// app becomes the active one, and with `refresh()`.
    private(set) var state: State
    /// The person is asked now.
    private(set) var isAsking = false

    @ObservationIgnored private let why: String?
    @ObservationIgnored private let system: System
    @ObservationIgnored private var asking: Task<Void, Never>?
    /// macOS gives an app that runs the answer about the screen from its start.
    @ObservationIgnored private var wasGiven = false
    /// One at a time: they share one window of System Settings.
    private static var guide: StitchAccessGuide?

    /// `why` stands in the bar. Without it the microphone and the camera take the phrase that the
    /// `Info.plist` of the app has for them.
    init(_ kind: Kind, why: String? = nil, system: System = System()) {
        self.kind = kind
        self.system = system
        self.why = why ?? kind.phrase
        state = system.state(kind)
        NotificationCenter.default.addObserver(
            forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main
        ) { [weak self] _ in MainActor.assumeIsolated { self?.refresh() } }
    }

    var isOn: Bool { state == .on }

    func refresh() {
        let next = wasGiven ? .on : system.state(kind)
        if next != state { state = next }
    }

    /// Asks the person, and answers when it is decided. Call it only for something that the person does now:
    /// after a no the next call asks again.
    ///
    /// macOS asks itself where it does that. Otherwise System Settings open at the right list with a bar over
    /// it that says what to do. As soon as the app is allowed they close, and the app is in front again. When
    /// the person closes them, the answer is no.
    @discardableResult
    func ask() async -> Bool {
        refresh()
        guard state != .on, state != .forbidden else { return isOn }
        if let asking {
            // Pressed once more: the list may be behind another window.
            if Self.guide != nil { system.open(kind) }
            await asking.value
            return isOn
        }
        isAsking = true
        let task = Task {
            await decide()
            // Before anybody who waits for it goes on.
            (asking, isAsking) = (nil, false)
            refresh()
        }
        asking = task
        await task.value
        return isOn
    }

    private func decide() async {
        if state == .notAsked {
            _ = await system.question(kind)
            return
        }
        Self.guide?.end()
        let guide = StitchAccessGuide(kind, why: why, system: system)
        Self.guide = guide
        system.enlist(kind)
        let isGiven = await guide.run()
        if kind == .screen { wasGiven = isGiven }
        if Self.guide === guide { Self.guide = nil }
    }

    // MARK: macOS

    static func read(_ kind: Kind) -> State {
        switch kind {
        case .accessibility: AXIsProcessTrusted() ? .on : .off
        case .screen: CGPreflightScreenCaptureAccess() ? .on : .off
        case .microphone, .camera:
            switch AVCaptureDevice.authorizationStatus(for: kind.media) {
            case .authorized: .on
            case .notDetermined: .notAsked
            case .restricted: .forbidden
            case .denied: .off
            @unknown default: .off
            }
        }
    }

    static func question(_ kind: Kind) async -> Bool {
        // macOS ends an app that asks without a phrase, and says so only in the log.
        precondition(kind.phrase != nil, "The Info.plist of the app needs \(kind.key ?? "a phrase")")
        return await AVCaptureDevice.requestAccess(for: kind.media)
    }

    static func isGiven(_ kind: Kind) async -> Bool {
        kind == .screen ? await canSeeScreen() : read(kind) == .on
    }

    /// The other answers about the screen are from the start of the app.
    nonisolated private static func canSeeScreen() async -> Bool {
        await withCheckedContinuation { answer in
            SCShareableContent.getExcludingDesktopWindows(true, onScreenWindowsOnly: true) {
                content, _ in answer.resume(returning: content != nil)
            }
        }
    }
}

extension StitchAccess.Kind {
    fileprivate var media: AVMediaType { self == .camera ? .video : .audio }

    /// Of the phrase in the `Info.plist`.
    fileprivate var key: String? {
        switch self {
        case .microphone: "NSMicrophoneUsageDescription"
        case .camera: "NSCameraUsageDescription"
        case .accessibility, .screen: nil
        }
    }
    fileprivate var phrase: String? {
        key.flatMap { Bundle.main.object(forInfoDictionaryKey: $0) as? String }
    }

    var pane: String {
        switch self {
        case .accessibility: "Privacy_Accessibility"
        case .screen: "Privacy_ScreenCapture"
        case .microphone: "Privacy_Microphone"
        case .camera: "Privacy_Camera"
        }
    }
}
