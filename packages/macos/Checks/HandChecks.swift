import AppKit

/// Only a hand begins what stands under the pointer. The pointer of these checks is their own: the person at
/// this Mac keeps the real one.
extension ShellCheck {
    /// A pointer that the checks move, in place of the real one while `work` runs.
    @MainActor
    final class Pointer {
        var place = NSPoint(x: 400, y: 400)
        private let hand = StitchHand.shared

        static func held(_ work: (Pointer) -> Void) {
            let pointer = Pointer()
            let before = (pointer.hand.pointer, pointer.hand.sinceMoved)
            pointer.hand.pointer = { pointer.place }
            pointer.hand.sinceMoved = { .infinity }
            work(pointer)
            (pointer.hand.pointer, pointer.hand.sinceMoved) = before
        }
        func move(by way: CGFloat) {
            place.x += way
            hand.hear(.mouseMoved)
        }
        /// Until the last move, turn of the wheel or press of the check before is over.
        func rest() {
            place.x += 50
            settle()
            settle()
        }
    }

    static func hand() {
        Pointer.held { pointer in
            let hand = StitchHand.shared
            let row = StitchHandHover()
            var lit = 0
            let light = { lit += 1 }

            pointer.rest()
            row.enter(light)
            settle()
            expect(lit == 0 && !hand.isMoving, "what came under a pointer that stands waits")
            pointer.move(by: 2)
            expect(lit == 0, "a hand that trembles does not begin it")
            pointer.move(by: 10)
            expect(lit == 1 && hand.isMoving, "a hand that moves begins it at once")
            pointer.move(by: 10)
            expect(lit == 1, "and only once")

            row.enter(light)
            expect(lit == 2, "what a hand comes to begins without waiting")

            pointer.rest()
            row.enter(light)
            row.leave()
            pointer.move(by: 10)
            expect(lit == 2, "what left before the hand came stays out")

            pointer.rest()
            pointer.move(by: 10)
            hand.hear(.scrollWheel)
            row.enter(light)
            pointer.move(by: 10)
            expect(lit == 2, "a list that runs under the pointer begins nothing")
            settle()
            pointer.move(by: 10)
            expect(lit == 3, "the hand does after it")

            pointer.rest()
            hand.hear(.leftMouseDown)
            row.enter(light)
            expect(lit == 3, "what a press brought waits as well")
            row.enter(afterPress: true, light)
            expect(lit == 4, "unless the view asks for it")
            row.leave()
            pointer.place.x += 10
            row.enter(afterPress: true, light)
            expect(lit == 4, "and only where it was pressed")
            row.leave()
        }
    }

    /// The words of a `toolTip` come by the same rule.
    static func handOfHints() {
        let window = NSWindow(
            contentRect: .init(x: 200, y: 300, width: 300, height: 200), styleMask: [.titled],
            backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        let button = NSButton(title: "Send", target: nil, action: nil)
        button.frame = .init(x: 20, y: 100, width: 80, height: 30)
        button.toolTip = "Send"
        window.contentView?.addSubview(button)
        window.stitchFollowViewer()
        window.orderBack(nil)
        let hints = StitchHints.shared
        hints.attach(to: window)
        func tell(_ x: CGFloat) {
            let event = NSEvent.mouseEvent(
                with: .mouseMoved, location: .init(x: x, y: 115), modifierFlags: [], timestamp: 0,
                windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 0, pressure: 0)
            guard let event else { return expect(false, "an event of the pointer") }
            hints.mouseMoved(with: event)
        }
        Pointer.held { pointer in
            pointer.rest()
            tell(60)
            settle()
            expect(button.toolTip == "Send" && hints.words == nil, "a button that came says nothing")
            pointer.move(by: 10)
            tell(60)
            wait("the words") { hints.words == "Send" }
            pointer.rest()
            tell(60)
            expect(hints.words == "Send", "they stay while the pointer stands on the button")
            tell(200)
            expect(hints.words == nil && button.toolTip == "Send", "and go when the button went away")
        }
        hints.detach(from: window)
        window.close()
    }
}
