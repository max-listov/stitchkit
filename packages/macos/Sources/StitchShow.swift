import AppKit

/// Waits for something that arrives by itself, such as the first answer of the service. Whoever asked
/// looks again afterwards: what is not there in time is not there.
@MainActor
func stitchSettle(atMost: Duration = .seconds(3), _ isReady: () -> Bool) async {
    let end = ContinuousClock.now + atMost
    while !isReady(), ContinuousClock.now < end, !Task.isCancelled {
        try? await Task.sleep(for: .milliseconds(20))
    }
}

/// The window's side of the command `show`: somebody outside, for example an agent, wants a person to see
/// a place. The answer is what the window shows then, and not what it was asked for.
///
/// `Place` is a place in the app's own words. How the question arrives is the app's too:
///
///     let show = StitchShow<Place>(
///         window: { _ in window.window }, open: { window.open($0, as: $1) }, current: { _ in window.place })
///     asks = StitchFeed {
///         for try await ask in client.window.asks() {
///             let told = await show.answer(ask.place, front: ask.front)
///             _ = try? await client.window.tell(…)
///         }
///     }
///     asks.start()
@MainActor
struct StitchShow<Place: Equatable> {
    struct Told {
        var stands: StitchStands
        /// What is open now; nil: nothing.
        var place: Place?
        /// The person fills in a sheet, so nothing was changed.
        var isBusy: Bool
    }

    /// The window that this place is in, while it is open. Without a place it is the usual one.
    var window: (Place?) -> NSWindow?
    /// Opens the place. Without one only the window comes, as it was left.
    var open: (Place?, StitchArrival) -> Void
    /// What is open now, as far as it is really there. The place that was asked for says which window is
    /// meant, when the app has several.
    var current: (Place?) -> Place?
    /// An app that has just started knows nothing yet, and would find nothing.
    var isReady: () -> Bool = { true }

    func answer(_ place: Place?, front: Bool) async -> Told {
        await stitchSettle(atMost: .seconds(5), isReady)
        // Another page would take away what is being filled in.
        let isBusy = place != nil && window(place)?.attachedSheet != nil
        if !isBusy, place != nil || front {
            open(place, front ? .front : .behind)
            if let place { await stitchSettle(atMost: .seconds(5)) { current(place) == place } }
        }
        // The new page is drawn, and the other windows have made room.
        try? await Task.sleep(for: .milliseconds(80))
        return Told(
            stands: window(place)?.stitchStands ?? .closed, place: current(place), isBusy: isBusy)
    }
}
