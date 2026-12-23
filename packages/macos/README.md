# stitchkit-macos

What every Mac app in the menu bar writes again: a panel that opens and closes like the system's own,
and a Quit that closes the window and leaves the item in the menu bar. It is Swift source for an app
built with `buildMacosApp` from
[`stitchkit/service-host/macos`](https://github.com/max-listov/stitchkit/blob/master/docs/guide/local-service.md#run-it-on-a-mac).

It has no look. Colours, corners, fonts, icons and buttons are the app's.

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
- A right click or Control-click opens the menu. The drag that moves the item is left to the system.
- The panel stands under its item and stays inside the screen. Content that is too tall gets a limit, so a `ScrollView` in it scrolls.
- The content exists only while the panel is open. What has to survive belongs in a model.
- The panel takes the keyboard without bringing the app to the front, and its buttons show their tool tips there.

`item.button` is the system's button: set its image, title and font there. Set the tool tip through
`item.toolTip`, which stays away from an open panel. `StitchMenuPanelLayout` holds the width, the
distances and `fadeIn`.

## Starting and quitting

| Set | What it does |
|---|---|
| `app.open` | Shows the window: a start by the person, a click on the Dock icon or in the Finder. Not called when the login started the app. |
| `app.leave` | Closes the window. With it, Quit closes the window and stays in the menu bar; Quit Completely ends the app. |
| `app.willEnd` | The last call before the process ends. |
| `app.dockItems` | Further items of the Dock menu. |
| `app.words` | The words of the ways out, for another language. |

A logout, a restart, an update and a script always end the app. Call `StitchApp.showInDock()` when a
window opens; Quit takes the icon away again. Put `app.quitItems(windowIsOpen: true)` into the app's
own main menu too.

You can take one half without the other: `StitchMenuBarItem` works in an app that has its own delegate.
