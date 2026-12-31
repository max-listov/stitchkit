import AppKit
import SwiftUI
import UserNotifications

/// The parts that need no window.
extension ShellCheck {
    // MARK: Notifications

    /// Two kinds of notices with buttons of their own, and what a press on them does.
    private static func answers(of door: StitchNotice, _ defaults: UserDefaults) {
        var (sent, gone, named) = ([UNNotificationRequest](), [String](), [Set<UNNotificationCategory>]())
        var (opened, pressed) = ([[String: String]](), [String]())
        var system = StitchNotifications.System(
            ask: {}, isBlocked: { false }, add: { sent.append($0) },
            remove: { gone += $0 }, removeAll: {}, follow: { _ in })
        system.name = { named.append($0) }
        let notices = StitchNotifications(defaults: defaults)
        notices.start(system: system, open: { opened.append($0) }) { button, place in
            pressed.append("\(button) \(place["request"] ?? "")")
        }
        notices.post(door)
        expect(named.isEmpty && sent[0].content.categoryIdentifier.isEmpty, "a notice without buttons")

        var wish = StitchNotice(id: "wish", title: "TV", body: "wants to beep", place: ["request": "7"])
        wish.buttons = [
            .init(id: "allow", title: "Allow", needsUnlock: true),
            .init(id: "deny", title: "Deny", isDangerous: true),
        ]
        var call = StitchNotice(id: "call", title: "Call", body: "", place: ["request": "8"])
        call.buttons = [.init(id: "later", title: "Later")]
        for notice in [wish, call, wish] { notices.post(notice) }
        let kinds = sent.map(\.content.categoryIdentifier)
        expect(kinds[1] == kinds[3] && kinds[1] != kinds[2], "one kind for one set of buttons")
        expect(named.map(\.count) == [1, 2], "macOS is told once of each, and of all of them")
        expect(Set(named[1].map(\.identifier)) == [kinds[1], kinds[2]], "so none takes the place of another")
        let actions = named[1].first { $0.identifier == kinds[1] }?.actions ?? []
        expect(actions.map(\.identifier) == ["allow", "deny"], "the buttons in their order")
        expect(actions.map(\.title) == ["Allow", "Deny"], "with their words")
        expect(actions.map(\.options) == [[.authenticationRequired], [.destructive]], "and what they are")

        notices.answer("allow", wish.place)
        notices.answer("later", call.place)
        expect(pressed == ["allow 7", "later 8"] && opened.isEmpty, "a press opens nothing")
        notices.answer(UNNotificationDefaultActionIdentifier, door.place)
        notices.answer(UNNotificationDismissActionIdentifier, door.place)
        expect(opened == [["section": "home"]] && pressed.count == 2, "a click on the notice opens its place")
        notices.withdraw(["wish"])
        expect(gone == ["wish"], "a notice with buttons is taken away as any other")
        notices.stop()
    }

    static func notifications() {
        let name = "com.stitchkit.check.notifications"
        let defaults = UserDefaults(suiteName: name)!
        defaults.removePersistentDomain(forName: name)
        defer { defaults.removePersistentDomain(forName: name) }
        var (asked, sent, gone, all) = (0, [UNNotificationRequest](), [String](), 0)
        let system = StitchNotifications.System(
            ask: { asked += 1 }, isBlocked: { true }, add: { sent.append($0) },
            remove: { gone += $0 }, removeAll: { all += 1 }, follow: { _ in })
        let door = StitchNotice(id: "door", title: "Open", body: "The door", place: ["section": "home"])

        let quiet = StitchNotifications(isOnAtFirst: false, defaults: defaults)
        quiet.start(system: system) { _ in }
        quiet.post(door)
        settle()
        expect(asked == 0 && sent.isEmpty, "off until the person turns it on")

        let notices = StitchNotifications(defaults: defaults)
        notices.post(door)
        expect(notices.isOn && sent.isEmpty, "nothing is sent before the start")
        notices.start(system: system) { _ in }
        wait("the answer of macOS") { notices.isBlocked }
        notices.post(door)
        expect(asked == 1 && sent.map(\.identifier) == ["door"], "one notice")
        expect(sent.first?.content.userInfo as? [String: String] == ["section": "home"], "with its place")

        for manner in [StitchNotice.Manner.silent, .listed] {
            var called = door
            called.manner = manner
            notices.post(called)
        }
        let contents = sent.map(\.content)
        expect(contents.map { $0.sound != nil } == [true, false, false], "only an ordinary one has a sound")
        expect(
            contents.map(StitchNotifications.presentation) == [
                [.banner, .list, .sound], [.banner, .list, .sound], [.list],
            ], "and what was told before comes without a banner")
        sent.removeLast(2)

        var holds = true
        func late() {
            notices.post("line", after: .milliseconds(100)) {
                holds ? StitchNotice(id: "", title: "Lost", body: "") : nil
            }
        }
        late()
        late()
        notices.withdraw(["line"])
        settle()
        expect(sent.count == 1 && gone == ["line"], "what is over in time is not told")
        holds = false
        late()
        settle()
        expect(sent.count == 1, "nor what does not hold any more")
        holds = true
        late()
        settle()
        late()
        settle()
        expect(sent.map(\.identifier) == ["door", "line"], "what holds is told once")
        notices.withdraw(["line"])
        late()
        settle()
        expect(sent.count == 3, "and again after it was over")

        answers(of: door, defaults)

        notices.set(false)
        notices.post(door)
        expect(sent.count == 3 && all == 1, "off takes away what was sent")
        expect(!StitchNotifications(defaults: defaults).isOn, "the next start remembers it")
        notices.set(true)
        notices.stop()
        notices.post(door)
        expect(sent.count == 3, "a build that has handed over is silent")
    }

    // MARK: Questions to the owner

    static func ownerAsks() {
        func ask(_ id: String) -> StitchOwnerAsks.Ask { .init(id: id, reason: "open \(id)") }
        let person = OwnerAsked()
        let owner = StitchOwnerAsks(
            pass: { ask in
                person.shown.append(ask.id)
                person.open += 1
                person.most = max(person.most, person.open)
                defer { person.open -= 1 }
                while person.says == nil {
                    guard !Task.isCancelled else {
                        // The window of macOS needs a moment to close.
                        try? await Task.detached { try await Task.sleep(for: .milliseconds(30)) }.value
                        return false
                    }
                    try? await Task.sleep(for: .milliseconds(2))
                }
                return try person.says?() ?? false
            },
            tell: { ask, answer in
                if person.isLost { throw CancellationError() }
                person.told.append("\(ask.id) \(answer.rawValue)")
            })

        owner.receive(nil)
        expect(!owner.isAsking, "without a question nobody is asked")
        owner.receive(ask("door"))
        owner.receive(ask("door"))
        wait("the question") { person.shown == ["door"] }
        expect(owner.isAsking, "the app is busy with it")
        person.says = { true }
        wait("the answer") { person.told == ["door confirmed"] && !owner.isAsking }
        owner.receive(ask("door"))
        settle()
        expect(person.shown == ["door"], "the service still names it, and nobody is asked twice")

        person.says = { false }
        owner.receive(ask("gate"))
        wait("the no") { person.told.last == "gate declined" && !owner.isAsking }
        person.says = { throw CocoaError(.featureUnsupported) }
        owner.receive(ask("roof"))
        wait("no answer") { person.told.last == "roof failed" && !owner.isAsking }

        person.says = nil
        owner.receive(ask("hall"))
        wait("the question") { person.shown.last == "hall" }
        owner.receive(ask("attic"))
        wait("the next one") { person.shown.last == "attic" }
        expect(person.most == 1, "never two questions over each other")
        owner.receive(nil)
        expect(!owner.isAsking, "a question that was taken back is over")
        wait("its window") { person.open == 0 }
        settle()
        expect(person.told.count == 3, "and has no answer")

        person.says = { true }
        person.isLost = true
        owner.receive(ask("shed"))
        wait("the lost answer") { person.shown.last == "shed" && !owner.isAsking }
        person.isLost = false
        owner.receive(ask("shed"))
        wait("the answer") { person.told.last == "shed confirmed" }
        expect(person.shown.count(where: { $0 == "shed" }) == 2, "an answer that was lost is asked for again")
    }

    /// A person who is asked, and what the service hears.
    @MainActor
    private final class OwnerAsked {
        var (shown, told) = ([String](), [String]())
        /// How many questions are on the screen, and how many there were at most.
        var (open, most) = (0, 0)
        /// What the person says; nil: nothing yet.
        var says: (() throws -> Bool)?
        var isLost = false
    }

    // MARK: Program

    static func program() {
        let shell = StitchProgram(name: "Check", command: ["/bin/sh", "-c"], environment: ["CHECK": "7"])
        func refusal(_ script: String) async -> StitchProgram.Refusal? {
            do { _ = try await shell.run([script]) } catch { return error as? StitchProgram.Refusal }
            return nil
        }
        complete {
            let said = try? await shell.run(["cat; echo $CHECK"], input: Data("in ".utf8))
            expect(said == Data("in 7\n".utf8), "the answer of the program")
            let found = try? await shell.run(["echo found; exit 1"], accepts: [0, 1])
            expect(found == Data("found\n".utf8), "a code that is an answer too")
            let words = #"{"error":"NOT_FOUND","details":{"message":"No lamp."},"_hint":"Name one."}"#
            let told = await refusal("echo 'note \(words)' >&2; exit 3")
            expect(told == .init(reason: "No lamp. Name one.", status: 3), "\(String(describing: told))")
            let bare = await refusal(#"echo '{"error":"NOT_FOUND","retryable":false}' >&2; exit 3"#)
            expect(bare?.reason == "NOT_FOUND", "a refusal without words says its code")
            let silent = await refusal("echo 'token 123' >&2; exit 4")
            expect(silent?.reason == "The Check program ended without a result.", "a log is not for the person")
        }
        let missing = StitchProgram(name: "Check", command: ["/nowhere/check"])
        expect(!missing.isInstalled && (try? missing.process([])) == nil, "a program that is not there")
    }

    // MARK: Service

    /// A program that keeps the state of its service in a file.
    static func service() {
        let file = FileManager.default.temporaryDirectory.appending(path: "check-\(UUID().uuidString)")
        // The stop goes on until this file is there, so the check looks while it does.
        let go = file.appendingPathExtension("go")
        defer { [file, go].forEach { try? FileManager.default.removeItem(at: $0) } }
        let script = """
            state=\(file.path)
            case "$1" in
            state) [ -e $state ] || exit 1; [ "$(cat $state)" = start ] && runs=true || runs=false
              [ "$(cat $state)" = cut ] && cut=true || cut=false
              echo '{"installed":true,"running":'$runs',"pid":null,"unfinished":'$cut',"lastExit":null,"plistPath":"/p","logPath":"/l","movePending":false,"later":1}' ;;
            uninstall) echo cut > $state; echo '{"error":"FAILED"}' >&2; exit 1 ;;
            restart) echo '{"error":"NOT_READY","details":{"message":"It did not answer."}}' >&2; exit 1 ;;
            stop) while [ ! -e $state.go ]; do sleep 0.02; done; echo stop > $state ;;
            *) echo $1 > $state ;;
            esac
            """
        let service = StitchService(
            label: "com.stitchkit.check.none",
            program: .init(name: "Check", command: ["/bin/sh", "-c", script, "check"]),
            arguments: { [$0?.rawValue ?? "state"] })
        expect(!service.hasDefinition && service.status == nil, "nobody has asked yet")
        complete {
            await service.refresh()
            expect(service.condition == .unknown, "no answer is not a stopped service")
            try? await service.perform(.start)
            expect(service.condition == .running && !service.isSilenceExpected, "it runs")
            do {
                try await service.perform(.restart)
                expect(false, "a refusal")
            } catch { expect(error.localizedDescription == "It did not answer.", "\(error)") }
            expect(service.working == nil && !service.isSilenceExpected, "a silence is a problem again")
            async let stopping: Void = service.perform(.stop)
            await stitchSettle { service.working != nil }
            expect(service.working == .stop && service.isSilenceExpected, "the person stops it")
            do {
                try await service.perform(.start)
                expect(false, "one at a time")
            } catch { expect(service.working == .stop, "the first one goes on") }
            try? Data().write(to: go)
            try? await stopping
            expect(service.condition == .stopped && service.isSilenceExpected, "it stays stopped")
            try? await service.perform(.start)
            expect(service.condition == .running && !service.isSilenceExpected, "started again")
            let update = await service.expectSilence {
                await service.refresh()
                return service.isSilenceExpected
            }
            expect(update && !service.isSilenceExpected, "it may pause during an update, and not after it")
            struct Refused: Error {}
            try? await service.expectSilence { throw Refused() }
            expect(!service.isSilenceExpected, "also after one that failed")
            // Stands for an installation that was cut off.
            try? await service.perform(.uninstall)
            expect(service.condition == .unfinished, "unfinished is not stopped")
        }
    }

    /// A program that says something else at each reading, and what the person is told of it.
    static func serviceWithoutStatus() {
        let full =
            #"{"installed":true,"running":true,"pid":7,"unfinished":false,"plistPath":"/p","logPath":"/l","movePending":false}"#
        let refusal = #"{"error":"NOT_A_MAC","details":{"message":"There is no launchd."},"_hint":"Use a Mac."}"#
        let asked = "The Check program was asked for the status of the service"
        let lost: [(script: String, words: String)] = [
            ("echo '\(refusal)' >&2; exit 1", "There is no launchd. Use a Mac."),
            ("exit 1", "The Check program ended without a result."),
            (
                "echo '\(full.replacing(#""plistPath":"/p","#, with: ""))'",
                "\(asked), and its answer has no “plistPath”."
            ),
            (
                "echo '\(full.replacing("7", with: #""7""#))'",
                "\(asked), and “pid” in its answer is of another kind."
            ),
            ("echo '[]'", "\(asked), and its answer is something else."),
            ("echo It runs", "\(asked), and its answer is something else."),
        ]
        var script = ""
        let service = StitchService(
            label: "com.stitchkit.check.none", program: .init(name: "Check", command: ["/bin/sh", "-c"]),
            arguments: { _ in [script] })
        expect(service.statusFailure == nil, "nobody has asked yet, so nothing failed")
        complete {
            for (said, words) in lost {
                script = "echo '\(full)'"
                await service.refresh()
                expect(service.condition == .running && service.statusFailure == nil, "a status has no failure")
                script = said
                await service.refresh()
                expect(service.condition == .unknown, "\(said) is no status")
                expect(service.statusFailure == words, "\(service.statusFailure ?? "nothing") for \(said)")
            }
        }
        struct Own: Decodable, Equatable { var current: Bool }
        struct Other: Decodable { var version: String }
        let runs = FileManager.default.temporaryDirectory.appending(path: "check-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: runs) }
        complete {
            expect((try? service.status(as: Own.self)) == nil, "no fields of its own without a status")
            script = "echo >> \(runs.path); echo '\(full.dropLast()),\"current\":true}'"
            await service.refresh()
            let own = try? service.status(as: Own.self)
            expect(own == Own(current: true), "what only this app knows: \(String(describing: own))")
            do {
                _ = try service.status(as: Other.self)
                expect(false, "a field that nobody said")
            } catch {
                let words = "\(asked), and its answer has no “version”."
                expect(error.localizedDescription == words, "\(error.localizedDescription)")
            }
            expect(service.condition == .running && service.statusFailure == nil, "the status itself is there")
            expect((try? Data(contentsOf: runs))?.count == 1, "the program ran once")
        }
        let missing = StitchService(
            label: "com.stitchkit.check.none", program: .init(name: "Check", command: ["/nowhere/check"]))
        complete { await missing.refresh() }
        expect(missing.statusFailure == "The Check program is not on this Mac.", "a program that is not there")
    }

    // MARK: Marks

    /// The name of the app and the word of a mark are asked for off the main thread too.
    nonisolated private static func word(_ name: String, in marks: StitchMarks) -> String? {
        StitchApp.name.isEmpty ? nil : marks.word(for: name)
    }
    /// `StitchMarks.checks` is what `macosMarksSource` wrote for this check.
    nonisolated private static var written: String? { StitchMarks.checks.word(for: "Anthropic") }

    static func marks() {
        let bitmap = NSBitmapImageRep(
            bitmapDataPlanes: nil, pixelsWide: 4, pixelsHigh: 4, bitsPerSample: 8, samplesPerPixel: 4,
            hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)
        let png = bitmap?.representation(using: .png, properties: [:])?.base64EncodedString() ?? ""
        let marks = StitchMarks(
            ["claude": .init(takesTextColor: true, png: png), "broken": .init(takesTextColor: false, png: "?")],
            aliases: ["anthropic": "claude"])
        expect(written == "claude" && StitchMarks.checks.image("claude", size: 8) != nil, "from the build")
        expect(marks.words == ["broken", "claude"], "every mark")
        let words = ["claude-code 2.1", "Anthropic", "my-claude", ""].map { word($0, in: marks) }
        expect(words == ["claude", "claude", nil, nil], "\(words)")
        let image = marks.image("Claude", size: 14)
        expect(image?.size == NSSize(width: 14, height: 14) && image?.isTemplate == true, "a mark")
        expect(marks.image("anthropic", size: 14) === image, "drawn once")
        expect(marks.image("broken", size: 14) == nil, "no picture")
    }

    // MARK: The look that both systems share

    static func look() {
        for symbol in StitchSymbol.allCases {
            expect(
                NSImage(systemSymbolName: symbol.rawValue, accessibilityDescription: nil) != nil,
                "no icon \(symbol.rawValue)")
        }
        expect(Color.stitchWindow == Color(nsColor: .windowBackgroundColor), "the window")
        expect(Color.stitchPage == Color(nsColor: .textBackgroundColor), "the page")
        expect(Color.stitchEdge == Color(nsColor: .separatorColor), "the edge")
        expect(StitchCorner.panel == 20, "the panel keeps its corners")
    }
}
