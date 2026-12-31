import AppKit

/// Asks for access with a stand-in for macOS: nothing here opens System Settings or changes what this Mac
/// allows. The bar is the real one, over a place where a window of theirs could be.
extension ShellCheck {
    @MainActor
    final class Mac {
        var state = StitchAccess.State.off
        var isGiven = false
        var settings: StitchSettingsWindow?
        /// What was done to macOS, in its order.
        var told: [String] = []

        var system: StitchAccess.System {
            StitchAccess.System(
                state: { _ in self.state },
                question: { _ in
                    self.told.append("question")
                    self.state = .on
                    return true
                },
                enlist: { self.told.append("enlist \($0)") }, isGiven: { _ in self.isGiven },
                settings: { self.settings },
                open: {
                    self.told.append("open \($0.pane)")
                    self.settings = .init(frame: CGRect(x: 300, y: 200, width: 740, height: 500), isFront: true)
                },
                quit: {
                    self.told.append("quit")
                    self.settings = nil
                }, restartStays: .milliseconds(300))
        }
    }

    private static var bar: NSWindow? {
        NSApp.windows.first { $0.isVisible && $0.contentView is StitchAccessBar }
    }
    private static func said() -> [String] {
        func labels(_ view: NSView) -> [String] {
            ((view as? NSTextField).map { [$0.stringValue] } ?? []) + view.subviews.flatMap(labels)
        }
        return bar?.contentView.map(labels) ?? []
    }

    static func access() {
        complete { await accessibility() }
        complete { await screen() }
        complete { await questions() }
        places()
    }

    private static func accessibility() async {
        let mac = Mac()
        let access = StitchAccess(.accessibility, why: "It moves windows.", system: mac.system)
        expect(!access.isOn && mac.told.isEmpty && bar == nil, "nobody is asked by itself")
        let wasActive = NSApp.isActive
        async let answer = access.ask()
        await stitchSettle { bar != nil }
        expect(access.isAsking && mac.told == ["enlist accessibility", "open Privacy_Accessibility"], "\(mac.told)")
        expect(said() == [StitchAccess.words.drag, "It moves windows."], "what to do and why: \(said())")
        expect(bar?.canBecomeKey == false && NSApp.isActive == wasActive, "the keyboard stays with System Settings")
        expect(bar?.canHide == false, "a hidden app shows it too")
        let first = bar?.frame
        let isOver = first?.minX == 500 && first?.minY == 214 && first?.width == 530
        expect(isOver, "over the list: \(String(describing: first))")
        mac.settings?.frame.origin.x += 50
        await stitchSettle { bar?.frame.minX == 550 }
        expect(bar?.frame.minX == 550, "it follows their window")
        mac.settings?.isFront = false
        await stitchSettle { bar == nil }
        expect(bar == nil && access.isAsking, "seen only while they are in front")
        async let again = access.ask()
        await stitchSettle { bar != nil }
        expect(mac.told.count == 3 && bar != nil, "pressed once more they come back: \(mac.told)")
        (mac.isGiven, mac.state) = (true, .on)
        let both = await (answer, again)
        expect(both == (true, true) && access.isOn && !access.isAsking, "the app knows it without a restart")
        expect(mac.told.last == "quit" && bar == nil, "System Settings close: \(mac.told)")
        mac.told = []
        let known = await access.ask()
        expect(known && mac.told.isEmpty, "what is allowed is not asked for")

        // The person closes System Settings.
        (mac.isGiven, mac.state) = (false, .off)
        access.refresh()
        expect(!access.isOn, "it was taken away")
        async let closed = access.ask()
        await stitchSettle { bar != nil }
        mac.settings = nil
        let no = await closed
        expect(!no && bar == nil && !mac.told.contains("quit"), "that is a no: \(mac.told)")
        let count = mac.told.count
        try? await Task.sleep(for: .milliseconds(400))
        expect(mac.told.count == count && !access.isAsking, "and nobody asks again")

        // The way back in the bar.
        async let left = access.ask()
        await stitchSettle { bar != nil }
        func button(_ view: NSView) -> StitchAccessBack? {
            view as? StitchAccessBack ?? view.subviews.lazy.compactMap(button).first
        }
        bar?.contentView.flatMap(button)?.performClick(nil)
        let gone = await left
        expect(!gone && mac.told.last == "quit" && bar == nil, "back closes them: \(mac.told)")
    }

    private static func screen() async {
        let (mac, other) = (Mac(), Mac())
        let access = StitchAccess(.screen, system: mac.system)
        async let answer = access.ask()
        await stitchSettle { bar != nil }
        expect(mac.told.first == "enlist screen" && said() == [StitchAccess.words.turnOnFirst], "\(said())")
        // macOS tells the app the old answer until it starts again.
        mac.isGiven = true
        await stitchSettle { said() == [StitchAccess.words.restart] }
        expect(said() == [StitchAccess.words.restart], "macOS wants to open the app again: \(said())")
        let isOn = await answer
        expect(isOn && access.isOn && !mac.told.contains("quit"), "the sheet of macOS stays: \(mac.told)")

        // A second question takes the place of the first.
        mac.isGiven = false
        let next = StitchAccess(.screen, system: mac.system)
        async let first = next.ask()
        await stitchSettle { bar != nil }
        let last = StitchAccess(.accessibility, system: other.system)
        async let second = last.ask()
        let replaced = await first
        await stitchSettle { bar != nil }
        expect(!replaced && !mac.told.contains("quit") && said() == [StitchAccess.words.drag], "\(said())")
        (other.isGiven, other.state) = (true, .on)
        let isOther = await second
        expect(isOther, "and gets its answer")
    }

    private static func questions() async {
        let mac = Mac()
        mac.state = .notAsked
        let access = StitchAccess(.microphone, system: mac.system)
        let yes = await access.ask()
        expect(yes && mac.told == ["question"], "macOS asks itself: \(mac.told)")
        (mac.state, mac.told) = (.forbidden, [])
        let no = await access.ask()
        expect(!no && mac.told.isEmpty, "nobody can allow it here")
        // What this Mac allows depends on who started the check, and reading it asks nobody.
        for kind in StitchAccess.Kind.allCases { _ = StitchAccess.read(kind) }
        expect(Set(StitchAccess.Kind.allCases.map(\.pane)).count == 4, "a list for each")
    }

    private static func places() {
        let sheet = CGRect(x: 1077, y: 475, width: 257, height: 235)
        let window = CGRect(x: 835, y: 67, width: 740, height: 1050)
        let shadow = CGRect(x: 900, y: 400, width: 120, height: 40)
        expect(StitchSettingsWindow.largest([sheet, window, shadow]) == window, "a sheet is not the window")
        expect(StitchSettingsWindow.largest([shadow]) == nil, "nor is a shadow")
        let visible = CGRect(x: 0, y: 80, width: 1500, height: 900)
        let low = StitchAccessGuide.frame(72, in: .init(x: 100, y: -200, width: 1200, height: 900), visible: visible)
        expect(low == CGRect(x: 300, y: 94, width: 640, height: 72), "inside the screen: \(low)")
        let bar = StitchAccessBar("Do it", why: String(repeating: "why ", count: 80), app: nil, back: ("Back", {}))
        expect(bar.height(for: 420) > bar.height(for: 640) && bar.height(for: 640) > 72, "long words get lines")
    }
}
