import AppKit
import SwiftUI

/// Whether a hand moves the pointer. macOS says that the pointer came to a view also when the view came to
/// the pointer: a list grew, a page scrolled, another screen opened. Nobody asked for anything then, so
/// nothing may light up or open. What came by itself waits here, and the first real move of the hand
/// begins it at once, wherever it lies under the pointer by then.
///
/// SwiftUI takes it in place of `onHover`, and hears `false` as honestly as before:
///
///     row.stitchHandHover { isUnder = $0 }
///
/// An `NSView` has one `StitchHandHover` and tells it what its tracking area says:
///
///     override func mouseEntered(with event: NSEvent) { hand.enter { [weak self] in self?.isUnder = true } }
///     override func mouseExited(with event: NSEvent) { hand.leave(); isUnder = false }
///
/// One that follows `mouseMoved` asks `StitchHand.shared.isMoving` before it shows something new.
@MainActor
final class StitchHand {
    static let shared = StitchHand()
    /// A hand that rests on the mouse moves it too, by less than this, in points.
    nonisolated static let slack: CGFloat = 3
    /// What comes under the pointer so soon after a move came by this move. It is counted from when the main
    /// thread is done with the move: SwiftUI tells of it later in an app that is busy.
    nonisolated static let step: TimeInterval = 0.1
    /// How long a way beyond the slack counts: after it a tremble alone is no move.
    nonisolated static let way: TimeInterval = 0.5
    /// A list still runs so long after the last turn of the wheel.
    nonisolated static let scroll: TimeInterval = 0.15
    /// What comes to the place of a press so soon after it came by the press.
    nonisolated static let press: TimeInterval = 2

    /// How long ago the pointer moved anywhere on this Mac, also over another app.
    var sinceMoved: () -> TimeInterval = {
        CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: .mouseMoved)
    }

    /// Where the pointer is. A check gives a place of its own and leaves the pointer of the person alone.
    var pointer: () -> NSPoint = { NSEvent.mouseLocation }

    /// Whether a button of the mouse is down, whichever it is and whatever app it was pressed over.
    var isPressed: () -> Bool = { NSEvent.pressedMouseButtons != 0 }

    /// Where the pointer was seen last, and where the way that is measured began.
    private var place = NSEvent.mouseLocation
    private var start = NSEvent.mouseLocation
    private var steppedAt = -TimeInterval.infinity
    private var travelledAt = -TimeInterval.infinity
    /// The main thread is not done yet with the last move.
    private var isTaken = false
    /// And that move went beyond the slack, so the way counts from the same moment as the step.
    private var hasTravelled = false
    private var scrolledAt = -TimeInterval.infinity
    private var pressed = (at: -TimeInterval.infinity, place: NSPoint.zero)
    private let waiting = NSHashTable<StitchHandHover>.weakObjects()
    /// While something waits: a panel lies over another app, which then gets the moves.
    private var elsewhere: Any?

    private init() {
        NSEvent.addLocalMonitorForEvents(matching: [
            .mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged, .scrollWheel,
            .leftMouseDown, .leftMouseUp,
        ]) { [weak self] event in
            self?.hear(event.type)
            return event
        }
    }

    /// A hand moves the pointer now.
    var isMoving: Bool {
        look()
        let now = isTaken ? steppedAt : Self.now
        return now - steppedAt <= Self.step && now - travelledAt <= Self.way
    }
    /// The pointer stands where it was pressed a moment ago: what comes there now was brought by that press.
    var isAfterPress: Bool {
        Self.now - pressed.at <= Self.press
            && Self.distance(pointer(), pressed.place) <= Self.slack
    }

    /// What an event of the pointer says. The place is asked of macOS and not of the event, which may be old.
    func hear(_ type: NSEvent.EventType) {
        switch type {
        case .scrollWheel:
            (scrolledAt, travelledAt, steppedAt) = (Self.now, -.infinity, -.infinity)
            hasTravelled = false
            rest()
        case .leftMouseDown, .leftMouseUp: pressed = (Self.now, pointer())
        default: step(to: pointer())
        }
    }

    fileprivate func wait(_ one: StitchHandHover) {
        // The way begins anew: what was moved before this came does not count for it.
        rest()
        waiting.add(one)
        guard elsewhere == nil else { return }
        elsewhere = NSEvent.addGlobalMonitorForEvents(matching: .mouseMoved) { [weak self] event in
            self?.hear(event.type)
        }
    }
    fileprivate func forget(_ one: StitchHandHover) {
        waiting.remove(one)
        if waiting.allObjects.isEmpty { stopListening() }
    }
    private func stopListening() {
        elsewhere.map(NSEvent.removeMonitor)
        elsewhere = nil
    }

    /// No window heard of the way the pointer made over another app. It counts only if it is made now.
    private func look() {
        let here = pointer()
        guard here != place else { return }
        if sinceMoved() <= Self.step { step(to: here) } else { rest() }
    }
    private func rest() {
        place = pointer()
        start = place
    }
    private func step(to here: NSPoint) {
        let now = Self.now
        guard now - scrolledAt > Self.scroll else { return rest() }
        (place, steppedAt) = (here, now)
        take()
        guard Self.distance(here, start) > Self.slack else { return }
        (start, travelledAt, hasTravelled) = (here, now, true)
        let begun = waiting.allObjects
        waiting.removeAllObjects()
        stopListening()
        for one in begun { one.begin() }
    }

    /// Says when the main thread has nothing more to do: by then the views have heard of the move.
    private func take() {
        guard !isTaken else { return }
        isTaken = true
        let idle = CFRunLoopActivity.beforeWaiting.rawValue
        let observer = CFRunLoopObserverCreateWithHandler(nil, idle, false, .max) { [weak self] _, _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.steppedAt = Self.now
                if self.hasTravelled { self.travelledAt = self.steppedAt }
                (self.isTaken, self.hasTravelled) = (false, false)
            }
        }
        CFRunLoopAddObserver(CFRunLoopGetMain(), observer, .commonModes)
    }

    private static var now: TimeInterval { ProcessInfo.processInfo.systemUptime }
    static func distance(_ one: NSPoint, _ other: NSPoint) -> CGFloat {
        hypot(one.x - other.x, one.y - other.y)
    }
}

/// What one view has under the pointer: begun by a hand, or waiting for one.
@MainActor
final class StitchHandHover {
    private var act: (() -> Void)?

    /// The pointer is on the view. `act` runs now if a hand brought it there, else with the next move of one.
    /// `afterPress`: a press that brought the view under the pointer counts as well, for a list that is
    /// pressed line after line at one place.
    func enter(afterPress: Bool = false, _ act: @escaping () -> Void) {
        let hand = StitchHand.shared
        if hand.isMoving || afterPress && hand.isAfterPress { return leave(then: act) }
        let isWaiting = self.act != nil
        self.act = act
        if !isWaiting { hand.wait(self) }
    }
    /// The pointer is not on it any more. What it lit the view puts out itself.
    func leave() { leave(then: nil) }

    private func leave(then next: (() -> Void)?) {
        if act != nil { StitchHand.shared.forget(self) }
        act = nil
        next?()
    }
    fileprivate func begin() {
        let act = act
        self.act = nil
        act?()
    }
}

private struct StitchHandHoverModifier: ViewModifier {
    let afterPress: Bool
    let act: (Bool) -> Void
    @StitchState private var hand = StitchHandHover()

    func body(content: Content) -> some View {
        content
            .onHover { isUnder in
                if isUnder { return hand.enter(afterPress: afterPress) { act(true) } }
                hand.leave()
                act(false)
            }
            .onDisappear { hand.leave() }
    }
}

extension View {
    /// `onHover` that only a hand begins (`StitchHand`).
    func stitchHandHover(afterPress: Bool = false, _ act: @escaping (Bool) -> Void) -> some View {
        modifier(StitchHandHoverModifier(afterPress: afterPress, act: act))
    }
}
