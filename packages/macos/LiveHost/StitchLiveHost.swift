import AppKit

/// The program of an installed app while somebody works on it. It holds the process and nothing of the
/// app: the app is a library, and a new build of it is loaded beside the one that runs and takes its
/// window over. So any edit arrives, and nothing closes.
///
/// `keepMacosAppLive` of `stitchkit/service-host/macos` writes the path of a build into `next`, and the
/// answer is in `shown`. macOS loads only what the developer of the app has signed, because the hardened
/// runtime stays on. The code of a build stays in memory until the app ends; its objects go when the next
/// one has taken over.
@main
enum StitchLiveHost {
    @MainActor static func main() {
        let app = NSApplication.shared
        let isInMenuBar = Bundle.main.object(forInfoDictionaryKey: "LSUIElement") as? Bool ?? false
        app.setActivationPolicy(isInMenuBar ? .accessory : .regular)
        let builds = StitchLiveBuilds()
        // What macOS hands out before the app runs would otherwise stay until the process ends, and the
        // whole first build with it.
        autoreleasepool { builds.begin() }
        withExtendedLifetime(builds) { app.run() }
    }
}

@MainActor
final class StitchLiveBuilds {
    private struct Refusal: Error, CustomStringConvertible { let description: String }

    private let folder = URL(
        filePath: Bundle.main.object(forInfoDictionaryKey: "StitchLiveFolder") as? String ?? "/")
    private var current: NSObject?
    /// The last build that was tried, also one that was refused.
    private var tried: String?
    private var isTaking = false
    private var changes: DispatchSourceFileSystemObject?

    private var next: String? {
        (try? String(contentsOf: folder.appending(path: "next"), encoding: .utf8))?
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    func begin() {
        // Without the folder of the checkout the app still has the build it was installed with.
        let own = Bundle.main.url(forResource: "StitchLiveApp", withExtension: "dylib")?
            .path(percentEncoded: false)
        for path in [next, own].compactMap({ $0 }) {
            do {
                let first = try load(path)
                (current, tried) = (first, path)
                // This program may also be started to answer one question, and is no app then.
                if first.perform(NSSelectorFromString("beginFirst")) != nil { follow() }
                return
            } catch { NSLog("The app was not loaded from %@: %@", path, "\(error)") }
        }
        exit(1)
    }

    private func follow() {
        let descriptor = open(folder.path(percentEncoded: false), O_EVTONLY)
        guard descriptor >= 0 else { return }
        let source = DispatchSource.makeFileSystemObjectSource(
            fileDescriptor: descriptor, eventMask: .write, queue: .main)
        source.setEventHandler { [weak self] in MainActor.assumeIsolated { self?.take() } }
        source.setCancelHandler { close(descriptor) }
        source.resume()
        changes = source
        // An edit can arrive between the first look and this one.
        take()
    }

    private func take() {
        guard !isTaking, let former = current, let path = next, path != tried else { return }
        (isTaking, tried) = (true, path)
        do {
            let new = try load(path)
            let done: @convention(block) () -> Void = { [weak self] in
                MainActor.assumeIsolated {
                    self?.current = new
                    self?.answer(path, "ok")
                }
            }
            _ = new.perform(NSSelectorFromString("beginAfter:done:"), with: former, with: done)
        } catch { answer(path, "\(error)") }
    }

    private func answer(_ path: String, _ words: String) {
        isTaking = false
        let line = words.replacingOccurrences(of: "\n", with: " ")
        try? "\(path)\n\(line)\n".write(
            to: folder.appending(path: "shown"), atomically: true, encoding: .utf8)
        // One more edit was saved meanwhile.
        take()
    }

    private func load(_ path: String) throws -> NSObject {
        guard let library = dlopen(path, RTLD_NOW | RTLD_LOCAL) else {
            throw Refusal(description: dlerror().map { String(cString: $0) } ?? "no library")
        }
        guard let make = dlsym(library, "stitch_live_app") else {
            throw Refusal(description: "the library has no stitch_live_app")
        }
        typealias Make = @convention(c) () -> UnsafeMutableRawPointer
        return Unmanaged<NSObject>.fromOpaque(unsafeBitCast(make, to: Make.self)())
            .takeRetainedValue()
    }
}
