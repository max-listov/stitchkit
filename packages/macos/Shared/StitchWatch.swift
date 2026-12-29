import Observation

/// Shows a part of an `@Observable` state in AppKit, and shows it again only when that part is another one. A
/// service sends its whole state after every change, and most of it is the same as before.
///
///     watch = StitchWatch({ model.count }) { field.stringValue = "\($0)" }
@MainActor
final class StitchWatch<Value: Equatable> {
    private let read: () -> Value
    private let show: (Value) -> Void
    private var last: Value?

    /// It ends with this object.
    init(_ read: @escaping () -> Value, show: @escaping (Value) -> Void) {
        (self.read, self.show) = (read, show)
        look()
    }

    private func look() {
        // Only the reading is observed. What `show` reads must not start it again.
        let value = withObservationTracking(read) { [weak self] in
            Task { @MainActor in self?.look() }
        }
        guard value != last else { return }
        last = value
        show(value)
    }
}
