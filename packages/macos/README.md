# stitchkit-macos

What every Mac app in the menu bar writes again: a panel that opens and closes like the system's own,
a Quit that closes the window and leaves the item in the menu bar, buttons that light up under the
pointer, and, if the app wants it, a start at login without a window. It is Swift source for an app
built with `buildMacosApp` from
[`stitchkit/service-host/macos`](https://github.com/max-listov/stitchkit/blob/master/docs/guide/local-service.md#run-it-on-a-mac).

It has no look. Colours, corners, fonts, icons and shapes are the app's.

```bash
bun add -d stitchkit-macos
```

```ts
import { buildMacosApp } from 'stitchkit/service-host/macos';
import { macosAppSources } from 'stitchkit-macos';

await buildMacosApp({
  // …
  presence: 'menu-bar',
  program: {
    kind: 'swift',
    sources: [...macosAppSources(), '/path/to/project/macos/App/Main.swift'],
  },
});
```

The files compile into the app's own module, so there is nothing to import in Swift. All names begin
with `Stitch`. macOS 14 or later.

Xcode is not needed: the Command Line Tools build these files. In your own views `@State` does need it
since the macOS 27 SDK, where it became a macro with a plugin that only Xcode has. The type behind it
works without:

```swift
typealias ViewState = SwiftUI.State

struct Row: View {
    @ViewState private var isOpen = false
    // …
}
```

## An app

```swift
import SwiftUI

@main enum Main {
    @MainActor static func main() {
        var home: HomeApp?
        StitchApp.run { app in home = HomeApp(app) }
    }
}

@MainActor final class HomeApp {
    private let item: StitchMenuBarItem

    init(_ app: StitchApp) {
        item = StitchMenuBarItem(name: "Home", panel: .init(width: 340)) {
            Text("Everything is off")
                .padding()
                .background(.regularMaterial, in: .rect(cornerRadius: 16))
        } menu: {
            app.quitItems(windowIsOpen: false)
        }
        item.button?.image = NSImage(systemSymbolName: "house", accessibilityDescription: nil)
    }
}
```

## The menu bar item

- A click opens the panel. A second click, a click elsewhere, Escape and a change of app close it.
- A press without a mouse, by VoiceOver or a script, opens and closes it too.
- A right click or Control-click opens the menu. The drag that moves the item is left to the system.
- The panel stands under its item and stays inside the screen. Content that is too tall gets a limit, so a `ScrollView` in it scrolls.
- The content exists only while the panel is open. What has to survive belongs in a model.
- The panel takes the keyboard without bringing the app to the front, and its buttons show their tool tips there.

`item.button` is the system's button: set its image, title and font there. Set the tool tip through
`item.toolTip`, which stays away from an open panel. `StitchMenuPanelLayout` holds the width, the
distances and `fadeIn`.

## Buttons under the pointer

A plain SwiftUI button does not answer the pointer. `StitchHoverButtonStyle` lights it up under the
pointer, more so while it is held down, and not while it is disabled. The shape and both colours are the
app's, so name your kinds once:

```swift
extension StitchHoverColors {
    static let home = Self(over: .primary.opacity(0.11), pressed: .primary.opacity(0.18))
    /// On a bright button.
    static let accent = Self(over: .white.opacity(0.13), pressed: .black.opacity(0.12))
}

extension ButtonStyle where Self == StitchHoverButtonStyle<Capsule> {
    static var homeCapsule: Self { .init(shape: Capsule(), colors: .home) }
    static var accentCapsule: Self { .init(shape: Capsule(), colors: .accent) }
}

extension ButtonStyle where Self == StitchHoverButtonStyle<Circle> {
    /// A bare icon: the light goes a little past it.
    static var homeIcon: Self {
        .init(shape: Circle(), colors: .home, reach: CGSize(width: 4, height: 4))
    }
}
```

`.stitchHover(Capsule(), colors: .home)` does the same for what is not a `Button`, such as a menu. For a
picture of the panel, `.environment(\.stitchHoverShown, true)` shows every control as it is under the pointer.

## Starting and quitting

| Set | What it does |
|---|---|
| `app.open` | Shows the window: a start by the person, a click on the Dock icon or in the Finder. Not called when the login started the app, or when it was started with `--menu-only`. With `--behind` the app in front keeps the keyboard. |
| `app.leave` | Closes the window. With it, Quit closes the window and stays in the menu bar; Quit Completely ends the app. |
| `app.willEnd` | The last call before the process ends. |
| `app.dockItems` | Further items of the Dock menu. |
| `app.words` | The words of the ways out, for another language. |

A logout, a restart, an update and a script always end the app. Call `StitchApp.showInDock()` when a
window opens; Quit takes the icon away again. Put `app.quitItems(windowIsOpen: true)` into the app's
own main menu too.

## After a restart

macOS brings back every app that was open at the logout as it was, with its window and Dock icon. That
stays so unless the app asks for a quiet start:

```swift
@MainActor final class HomeApp {
    private let login = StitchLoginItem()

    init(_ app: StitchApp) {
        // …
        login.startQuietly()
    }
}
```

After a login the app then stands in the menu bar only, also when its window was open before. macOS no
longer opens it again by itself; instead `startQuietly` makes it a login item at the first start of the
installed app. It does not turn the item on again after the person turned it off, also not after an
update. An app outside `/Applications` and `~/Applications` does not become a login item. macOS does not
tell whether the person turned an app off or never decided, so an app that has had its own switch until
now is turned on once more.

A switch for the settings shows `login.state` and calls `login.set`, which throws what macOS answers:

```swift
Toggle("Open at login", isOn: Binding(
    get: { login.state == .on },
    set: { on in
        do { try login.set(on) } catch { problem = error.localizedDescription }
    }))
    .disabled(login.state == .notInstalled)
    .onAppear { login.refresh() }
```

`.needsApproval` means that the person has to allow it in System Settings; `StitchLoginItem.openSettings()`
opens the place.

An app that has its own delegate can use it too. It opens its window at the start only when
`StitchApp.startedQuietly` is false.

After an update the app stays without its window too, when `installMacosApp` gets
`quietArgs: ['--menu-only']`.

## While you work on it

[`runMacosAppLive`](https://github.com/max-listov/stitchkit/blob/master/docs/guide/local-service.md#see-an-edit-at-once)
shows an edit in the running app at once. It needs `macosLiveSources()` beside the other sources, and one
line before the first window opens:

```swift
#if STITCH_LIVE
StitchLiveReload.shared.start()
#endif
```

Windows come back where they were. For what only the app knows, such as an open section, give it two
functions; the value is `Codable`:

```swift
#if STITCH_LIVE
StitchLiveReload.shared.start(save: { model.section }, restore: { model.section = $0 })
#endif
```

The condition is set in a live build only, and the file is only in `macosLiveSources()`: never give that
to `buildMacosApp`, and nothing of it is in a released app.

### In the installed app

[`keepMacosAppLive`](https://github.com/max-listov/stitchkit/blob/master/docs/guide/local-service.md#see-an-edit-in-the-installed-app)
shows every edit in the installed app, in the same process and the same window. It takes
`macosInstalledLiveSources()`, and the app needs two things.

Its own start is left out, because another program holds the process:

```swift
#if !STITCH_LIVE_APP
@main
#endif
enum Main { … }
```

And one more file, which a release does not compile, says what one build hands to the next. The two builds
share no type, so only plain values and objects of macOS go across:

```swift
@_cdecl("stitch_live_app")
public func stitchLiveApp() -> UnsafeMutableRawPointer { StitchLiveBuild.make { AppDelegate() } }

extension AppDelegate: StitchLiveApp {
    /// What the person looks at.
    var place: [String: Any] { ["section": model.section.rawValue] }
    /// Something only the app knows of. A word that is typed and an open sheet are waited for anyway.
    var isBusy: Bool { bar?.isOpen == true }

    /// Reads what will be shown, while the build before is still on screen. Announce nothing here.
    func warm(for place: [String: Any]) async {
        model.section = (place["section"] as? String).flatMap(Section.init) ?? .home
        await model.load()
    }

    /// Ends connections and timers. The window keeps its content until the next build puts in its own.
    func leave() -> [String: Any] {
        model.stop()
        return place.merging(["window": window as Any, "item": bar?.leave() as Any]) { $1 }
    }

    func begin(after left: [String: Any]) {
        bar = makeBar(in: left["item"] as? NSStatusItem)
        guard let window = left["window"] as? NSWindow else { return }
        let frame = window.frame
        window.contentViewController = makeContent()
        window.setFrame(frame, display: true)
        self.window = window
    }
}
```

A SwiftUI list finds its rows only when it is drawn, so one that is made in `begin` comes up at its top. To
keep the place, make the content in `warm`: put it into a window that is never shown, at the size of the
real one, scroll it there, and move its `contentViewController` over in `begin`.

`StitchMenuBarItem(name:panel:in:)` takes the item that the `leave()` of the one before gave away. An app
that runs with `StitchApp` writes a small class for `StitchLiveApp` and answers with it as `delegate`.

You can take one half without the other: `StitchMenuBarItem` works in an app that has its own delegate.
