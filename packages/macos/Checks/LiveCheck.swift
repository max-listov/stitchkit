import AppKit

/// The app of the check of an installed app that is worked on. `BUILD` is another text in each build, and
/// the second one also has another property, which no replacement of a function could bring.
@_cdecl("stitch_live_app")
public func stitchLiveApp() -> UnsafeMutableRawPointer { StitchLiveBuild.make { LiveCheck() } }

@MainActor
final class LiveCheck: NSObject, NSApplicationDelegate, StitchLiveApp {
    nonisolated static let build = "BUILD"
    #if SECOND
        let added = [1, 2, 3]
    #else
        let added: [Int] = []
    #endif
    private var window: NSWindow?
    private var item: StitchMenuBarItem?
    private var section = "none"

    var place: [String: Any] { ["section": section] }

    func applicationDidFinishLaunching(_ notification: Notification) {
        section = "journal"
        // A person may work at this Mac.
        StitchApp.viewer = .nobody
        let made = NSWindow(
            contentRect: .init(x: 90, y: 110, width: 420, height: 260),
            styleMask: [.titled, .resizable], backing: .buffered, defer: false)
        made.isReleasedWhenClosed = false
        window = made
        begin(in: nil)
        made.stitchFollowViewer()
        made.orderBack(nil)
        say("first")
        // The next build is offered meanwhile, and has to wait for the end of this.
        let sheet = NSPanel(
            contentRect: .init(x: 0, y: 0, width: 200, height: 80), styleMask: [.titled],
            backing: .buffered, defer: false)
        sheet.stitchFollowViewer()
        made.beginSheet(sheet)
        Task {
            try? await Task.sleep(for: .seconds(2))
            say("sheet closed")
            made.endSheet(sheet)
        }
    }

    func warm(for place: [String: Any]) async { section = place["section"] as? String ?? "lost" }

    func leave() -> [String: Any] {
        var left = place
        left["window"] = window
        left["item"] = item?.leave()
        (window, item) = (nil, nil)
        say("left")
        return left
    }

    func begin(after left: [String: Any]) {
        window = left["window"] as? NSWindow
        begin(in: left["item"] as? NSStatusItem)
        say("began")
    }

    private func begin(in given: NSStatusItem?) {
        window?.contentView = NSTextField(labelWithString: Self.build)
        let bar = StitchMenuBarItem(name: "StitchKit Check", panel: .init(width: 200), in: given) {
            NSViewWrapper()
        }
        if given == nil { bar.button?.title = "SK" }
        item = bar
    }

    deinit { Self.note("gone | build \(Self.build)\n") }

    /// One line for each thing that happened, for the test to read.
    private func say(_ what: String) {
        let text = (window?.contentView as? NSTextField)?.stringValue ?? "-"
        let line =
            "\(what) | build \(Self.build) \(added.count) | pid \(getpid()) | window \(window?.windowNumber ?? 0) \(window.map { NSStringFromRect($0.frame) } ?? "-") \(text) | bar \(item?.button?.title ?? "-") | \(section)\n"
        Self.note(line)
    }

    nonisolated private static func note(_ line: String) {
        let folder = Bundle.main.object(forInfoDictionaryKey: "StitchLiveFolder") as? String ?? "/"
        let url = URL(filePath: folder).appending(path: "log")
        let before = (try? String(contentsOf: url, encoding: .utf8)) ?? ""
        try? (before + line).write(to: url, atomically: false, encoding: .utf8)
    }
}

import SwiftUI

private struct NSViewWrapper: View {
    var body: some View { Text(LiveCheck.build) }
}
