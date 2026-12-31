import AppKit

/// How a window comes to the screen.
nonisolated enum StitchArrival: Sendable {
    /// A person opened it, so it gets the keyboard.
    case person
    /// Somebody shows it to a person: it stands before the others, and the keyboard stays where it is.
    case front
    /// It is there for whoever looks. Nothing that a person does now changes.
    case behind
}

/// Who looks at the windows of this run.
nonisolated enum StitchViewer: Sendable, CaseIterable {
    /// The person at this Mac, as in every app that is used.
    case person
    /// Nobody: a check. The windows are open for the app, transparent, and let every click through.
    case nobody
    /// A camera: a program that takes pictures of the windows. They are drawn whole, and wait behind the
    /// others. Whoever takes the picture chooses their screen.
    case camera

    /// Only a person gets a Dock icon and the keyboard, and has a window come before the others.
    var isPerson: Bool { self == .person }
    var alpha: CGFloat { self == .nobody ? 0 : 1 }
}

/// Where a window is among the windows of all apps.
nonisolated enum StitchStands: String, Codable, Sendable {
    case front
    /// Another window stands before it, at least partly.
    case behind
    /// It is in the Dock.
    case minimized
    /// It is on another desktop.
    case elsewhere
    case closed

    /// A window as the list of the system has it: its number, and its place counted from the top of the
    /// main screen.
    struct Shown: Equatable, Sendable {
        var number: Int
        var frame: CGRect
    }

    /// Where `number` is among the windows on the screens, the one before all others first. A window beside
    /// it or on another screen may come first in that list and takes nothing of it away. `parts` are the
    /// windows that belong to it, such as its sheet.
    static func among(_ windows: [Shown], number: Int, parts: Set<Int> = []) -> StitchStands {
        guard let place = windows.firstIndex(where: { $0.number == number }) else { return .behind }
        let frame = windows[place].frame
        let isCovered = windows[..<place].contains { other in
            let shared = other.frame.intersection(frame)
            return !parts.contains(other.number) && shared.width > 0 && shared.height > 0
        }
        return isCovered ? .behind : .front
    }
}

extension NSWindow {
    /// For a window that comes to the screen in another way than with `stitchArrive`, such as a sheet: it is
    /// as `StitchApp.viewer` needs it. Call it before the window is shown.
    func stitchFollowViewer() {
        let viewer = StitchApp.viewer
        guard !viewer.isPerson else { return }
        // A picture that is taken at once would have the window halfway.
        (alphaValue, animationBehavior) = (viewer.alpha, .none)
        if viewer == .nobody { ignoresMouseEvents = true }
    }

    /// A window that was shown with an alpha of 0 comes up slowly for a person, and at once for the others.
    func stitchFadeIn(over seconds: TimeInterval) {
        guard StitchApp.viewer.isPerson, seconds > 0 else { return alphaValue = StitchApp.viewer.alpha }
        NSAnimationContext.runAnimationGroup { context in
            context.duration = seconds
            animator().alphaValue = 1
        }
    }

    /// `isNew`: it was not open before, so it has no place among the others yet.
    func stitchArrive(_ arrival: StitchArrival, isNew: Bool) {
        stitchFollowViewer()
        switch (StitchApp.viewer, arrival) {
        case (.camera, _), (_, .behind):
            // Behind all of them: anywhere else it could cover what a person reads on another screen.
            if isNew { orderBack(nil) }
        case (.person, .person): makeKeyAndOrderFront(nil)
        case (.nobody, .person): orderFrontRegardless()
        case (_, .front):
            if isMiniaturized { deminiaturize(nil) }
            // On another desktop nobody would see it.
            let usual = collectionBehavior
            collectionBehavior.insert(.moveToActiveSpace)
            orderFrontRegardless()
            collectionBehavior = usual
        }
    }

    var stitchStands: StitchStands {
        if isMiniaturized { return .minimized }
        guard isVisible else { return .closed }
        guard isOnActiveSpace else { return .elsewhere }
        // Nobody sees it, so it stands before nothing.
        guard alphaValue > 0, screen != nil else { return .behind }
        let parts = (sheets + (childWindows ?? [])).map(\.windowNumber)
        return .among(Self.stitchShown, number: windowNumber, parts: Set(parts))
    }

    /// The usual windows on all screens, whoever has them, the one before all others first. Menus, panels
    /// and the Dock are on other levels.
    static var stitchShown: [StitchStands.Shown] {
        let all =
            CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
            as? [[CFString: Any]] ?? []
        return all.compactMap { window in
            guard window[kCGWindowLayer] as? Int == 0, (window[kCGWindowAlpha] as? Double ?? 1) > 0,
                let number = window[kCGWindowNumber] as? Int,
                let bounds = window[kCGWindowBounds] as? NSDictionary,
                let frame = CGRect(dictionaryRepresentation: bounds)
            else { return nil }
            return .init(number: number, frame: frame)
        }
    }

    /// Opens where it was left, and keeps the place under this name from now on.
    ///
    /// AppKit reads a kept place by itself, but fits it to the screen the window is on, and a window that
    /// was just made is on the main one: a window of a larger monitor comes back on the smaller screen,
    /// narrower, and that is kept over the place it had. So the place is read before and given once more
    /// after.
    func stitchKeepPlace(as name: String) {
        let kept = UserDefaults.standard.string(forKey: "NSWindow Frame \(name)")
            .flatMap(Self.stitchPlace)
        center()
        setFrameAutosaveName(name)
        // Its monitor may be gone since: then it is where AppKit has put it.
        guard let kept,
            NSScreen.screens.contains(where: { screen in
                let shared = screen.frame.intersection(kept)
                return !shared.isNull
                    && shared.width * shared.height > kept.width * kept.height / 2
            })
        else { return }
        setFrame(kept, display: false)
    }

    /// The first four numbers are the window, the others the screen it was on.
    nonisolated static func stitchPlace(_ words: String) -> CGRect? {
        let numbers = words.split(separator: " ").prefix(4).compactMap { Double($0) }
        guard numbers.count == 4, numbers[2] > 0, numbers[3] > 0 else { return nil }
        return CGRect(x: numbers[0], y: numbers[1], width: numbers[2], height: numbers[3])
    }
}
