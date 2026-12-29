import SwiftUI
import UIKit

/// An app for the iPhone from the files both systems share and a generated client. It shows what they look
/// like, checks that they work here, and says so on its output.
@main
struct PhoneCheck: App {
    var body: some Scene {
        WindowGroup { PhoneScreen() }
    }
}

struct PhoneScreen: View {
    @StitchState private var done: [String] = []

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: StitchSpace.group) {
                HStack(spacing: StitchSpace.item) {
                    if let mark = StitchMarks.checks.image("Claude Code", size: 24) {
                        Image(stitch: mark)
                    }
                    Text("StitchKit").font(.stitchBody)
                }
                card(done.isEmpty ? ["…"] : done)
                VStack(alignment: .leading, spacing: StitchSpace.item) {
                    ForEach(StitchSymbol.allCases, id: \.self) { symbol in
                        Label(symbol.rawValue, stitch: symbol).font(.stitchRow)
                    }
                }
                Text("Detail").font(.stitchDetail).foregroundStyle(.secondary)
                Text("12:30").font(.stitchFine).foregroundStyle(.tertiary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(StitchSpace.edge)
        }
        .background(Color.stitchWindow)
        .task { await check() }
    }

    private func card(_ lines: [String]) -> some View {
        VStack(alignment: .leading, spacing: StitchSpace.line) {
            ForEach(lines, id: \.self) { Label($0, stitch: .done) }
        }
        .font(.stitchRow)
        .padding(StitchSpace.group)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.stitchPage, in: .rect(cornerRadius: StitchCorner.card))
        .overlay { RoundedRectangle(cornerRadius: StitchCorner.card).strokeBorder(Color.stitchEdge) }
    }

    private func say(_ what: String) {
        done.append(what)
        print("phone: \(what)")
    }

    private func check() async {
        do {
            look()
            say("the look")
            try await following()
            say("following")
            try await connections()
            print("phone: passed")
        } catch { fatalError("\(error)") }
    }

    private func expect(_ condition: Bool, _ what: String, line: Int = #line) {
        guard condition else { fatalError("PhoneCheck.swift:\(line): \(what)") }
    }

    /// A Mac with much to do is slow, so what has to happen is waited for.
    private func until(_ what: String, line: Int = #line, _ isTrue: () -> Bool) async throws {
        for _ in 0..<500 where !isTrue() { try await Task.sleep(for: .milliseconds(20)) }
        expect(isTrue(), what, line: line)
    }

    private func look() {
        for symbol in StitchSymbol.allCases {
            expect(UIImage(systemName: symbol.rawValue) != nil, "no icon \(symbol.rawValue)")
        }
        let mark = StitchMarks.checks.image("claude-code 2.1", size: 14)
        expect(mark?.size == CGSize(width: 14, height: 14), "the size of a mark: \(String(describing: mark))")
        expect(mark?.renderingMode == .alwaysTemplate, "a mark without colours takes that of the text")
        expect(StitchMarks.checks.image("nobody", size: 14) == nil, "no guess")
        for color in [Color.stitchWindow, .stitchPage, .stitchEdge, .stitchFill] {
            let (light, dark) = (UITraitCollection(userInterfaceStyle: .light), UITraitCollection(userInterfaceStyle: .dark))
            let own = UIColor(color)
            expect(own.resolvedColor(with: light) != own.resolvedColor(with: dark), "\(color) in the dark")
        }
    }

    private func following() async throws {
        let center = NotificationCenter()
        var lines = 0
        let feed = StitchFeed(system: center) {
            lines += 1
            try await Task.sleep(for: .seconds(60))
        }
        feed.start()
        try await until("a line") { lines == 1 }
        center.post(name: UIApplication.willEnterForegroundNotification, object: nil)
        try await until("a new line when the app is on the screen again") { lines == 2 }
        feed.stop()

        let work = StitchWork()
        work.run { throw StitchClientError.unreachable("away") }
        try await until("the words of the failure") { work.failure == "Could not connect: away" }
    }

    /// The simulator shares the network and the disk of its Mac, so all three ways are open.
    private func connections() async throws {
        let (base, path) = (URL(string: CommandLine.arguments[1])!, CommandLine.arguments[2])
        func socket(_ path: String) -> StitchClient {
            StitchClient(transport: StitchUnixSocketTransport(path: path), retries: 0)
        }
        func service(_ path: String) -> StitchClient {
            StitchClient(transport: StitchServiceTransport(open: ServiceConnection(path: path).open), retries: 0)
        }
        let (absent, broken) = (path + ".none", path + ".cut")
        try await Relay(client: StitchClient(baseURL: base), absent: socket(absent), broken: socket(broken)).run()
        say("URLSession")
        try await Relay(client: socket(path), absent: socket(absent), broken: socket(broken)).run()
        say("a Unix socket")
        try await Relay(client: service(path), absent: service(absent), broken: service(broken)).run()
        say("calls of a named service")
    }
}
