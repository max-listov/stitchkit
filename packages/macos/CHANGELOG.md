# Changelog

## [Unreleased]

## [0.3.0] - 2026-12-31

A phone is allowed to answer for the owner with a face and a finger, and nobody types a code. Popovers of an AppKit view stay on the screen, and a notice can have buttons.

### ⚠️ Breaking changes

**Who must act:** apps that use `StitchPhones` or `StitchPhoneKey` ([migration](UPGRADING.md#unreleased-migration-a-phone-without-a-code)).

- `stitchkit-macos`: a phone becomes known by the QR code that connects it, and may answer after Face ID on the phone and Touch ID on the Mac ([migration](UPGRADING.md#unreleased-migration-a-phone-without-a-code), [ADR 0441](../../docs/decisions/0441-a-phone-is-allowed-with-a-face-and-a-finger.md)). The owner had to type 16 characters from the phone.
  - Before: `begin(for: named)`, `take(offer)`, `allow(typed: code)`. After: `invite()`, `pin(…)`, and then `begin(for: device)`, `take(signature)`, `allow()`.
  - `stop` takes the right away and keeps the key, so one button gives it back.
  - Phones that were allowed before have to read a QR code once.
  - **Affects:** `stitchkit-macos` `StitchPhones`, `StitchPhoneKey`, `StitchPhoneIdentity`, `StitchOwnerChallenge`

### Added

- `stitchkit-macos`: `StitchPopover` opens a popover with a view of SwiftUI beside a place in an `NSView` and keeps all of it on the screen. See [a popover](README.md#a-popover).
  It knows the size of the content before it opens, takes another side where the wanted one has no room, finds its place again when the content grows, and closes when the place is gone.
  `ground` is a colour behind the content that reaches into the arrow.
- `stitchkit-macos`: a `StitchNotice` can have `buttons`, and `StitchNotifications.start` takes `press`, which gets the name of the button and the `place` of the notice. See [an answer in the notice](README.md#an-answer-in-the-notice).
  An app that names notification categories to macOS itself stops doing so: the kit names them all, and macOS keeps only the last list.

### Fixed

- `stitchkit-macos`: a window counts as `behind` only when another one covers a part of it. A window on another screen, or beside it, no longer makes `show --front` answer that the window is behind.
  Its own sheet does not count either. A window that nobody sees, because it is transparent or on no screen, is still `behind`.
- `stitchkit-macos`: a hint no longer opens while a button of the mouse is down, as when something is dragged over a control. It comes with the first move after the release.
  A check that gives `StitchHand.shared.pointer` a place of its own may give `isPressed` too.
- `stitchkit-macos`: what a hand came to lights up also when the app was busy for more than half a second right after the move. It stayed dark until the next move.
- `stitchkit-macos`: a click on the item in the menu bar opens the panel also when the app is hidden, for example after a start with `open -gj`, and the other windows of the app stay hidden.
  The panel did not come at all, or it brought all the windows back. When the app was hidden while the panel was open, the content of the panel was kept and went on working after it closed.
  The bar that `StitchAccess` puts over System Settings comes in a hidden app too.

## [0.2.3] - 2026-12-29

Part of the files now also builds for an iPhone, with system colours, text sizes, distances and icons under one name on both. Hints and hovers begin only when a hand moves the pointer.

### Added

- `stitchkit-macos`: `iosAppSources()` names the files an app for the iPhone can use, iOS 17 or later: `StitchFeed`, `StitchLook`, `StitchMarks`, `StitchOwnerChallenge`, `StitchPhoneKey`, `StitchRecords`, `StitchState`, `StitchWatch` and `StitchWork`. See [an app for the iPhone](README.md#an-app-for-the-iphone).
- `stitchkit-macos`: `StitchLook.swift` has the colours, text sizes, distances, corners and icons that both systems share. On a Mac they are the values of the system, so nothing there looks different.
- `stitchkit-macos`: `Image(stitch:)` shows a mark or an icon on both systems.
- `stitchkit-macos`: `StitchPhones` keeps the iPhones that may answer for the owner and checks what they signed, and `StitchPhoneKey` signs on the iPhone with Face ID. See [an answer from the phone](README.md#an-answer-from-the-phone).
  The whole way with a real iPhone and Face ID has not been tried yet. An app that does not make a `StitchPhones` has none of it.
- `stitchkit-macos`: `StitchHand` tells whether a hand moves the pointer, and `.stitchHandHover` stands in for `onHover`: a row that a list moved under a resting pointer does not light up. See [only a hand begins it](README.md#only-a-hand-begins-it).

### Changed

- `stitchkit-macos`: hints and the light of `StitchHoverButtonStyle` begin only when a hand moves the pointer, and not when a control comes under a pointer that stands.
  An app does nothing for it. A check that calls `mouseEntered` or `mouseMoved` itself moves the pointer first: it gives `StitchHand.shared.pointer` a new place, more than three points away, and calls `StitchHand.shared.hear(.mouseMoved)`.

## [0.2.2] - 2026-12-27

Controls with hints no longer allocate hidden AppKit views or tracking areas until the pointer hovers over them.

### Changed

- `stitchkit-macos`: `.stitchHint(...)` accepts optional `String?` and mounts `StitchHintArea` lazily on hover.
  Skips mounting any AppKit view when the hint text is empty or `nil`, eliminating idle `NSView`, `_NSViewLayoutAux`, and per-control `NSTrackingArea` allocations at rest.

## [0.2.1] - 2026-12-27

Closing a window taken over from another owner no longer crashes the app on release.

### Fixed

- `stitchkit-macos`: `StitchWindow.take(_:)` now disables `isReleasedWhenClosed` on adopted windows and `windowWillClose(_:)` detaches `toolbar?.delegate` and `delegate`, preventing AppKit double-release crashes when closing an adopted `NSWindow`.
  **Affects:** `stitchkit-macos` `StitchWindow`

## [0.2.0] - 2026-12-27

The window, its menu, hints and notifications of a menu bar app no longer have to be written again.

### ⚠️ Breaking changes

**Who must act:** apps that set `open` of `StitchApp`, or that call `StitchApp.showInDock()` while they start ([migration](UPGRADING.md#open-for-whom)).

- `stitchkit-macos`: `StitchApp.open` is told for whom the window comes ([migration](UPGRADING.md#open-for-whom)). An app whose window opened only after the first answer of its service took the keyboard after a start with `--behind`, because that start counted only while macOS launched the app.
  - Before: `app.open = { window.show() }`. After: `app.open = { window.show(as: $0) }`.
  - `StitchApp.showInDock()` no longer looks at `--behind` itself: say `showInDock(as: .behind)`.
  - **Affects:** `stitchkit-macos` `StitchApp`

### Added

- `StitchWindow` is a window that exists only while it is open and comes back where it was, also on a larger second monitor ([README](README.md#the-window)).
  - `StitchSplit` and `StitchPages` arrange its content, and `StitchArrival` says whether it comes for a person or without disturbing one.
  - `StitchToolbar` is its toolbar from a choice, a menu, a search and buttons that the app names.
- `StitchMenu` makes the main menu from the usual items and the app's own ([README](README.md#the-main-menu)).
- `StitchHints` says the tool tips of a window soon after the pointer comes to rest, and `.stitchHint` those of a SwiftUI view ([README](README.md#hints)).
  - Each part of an `NSSegmentedControl` says its own words, and `room` of `StitchHint` puts a hint at one place in a view, such as a word of a text.
- `StitchNotifications` sends notices with a switch of the app's own, and tells a lost connection only when it lasts ([README](README.md#notifications)).
  - `manner` sends one without a sound, or only as a line in Notification Center.
- `.stitchPanelSurface()` is the background of the panel in the menu bar ([README](README.md#the-background-of-the-panel)).
- `StitchShow` opens a place in the window for a command and answers with what is really open ([README](README.md#show-a-place-in-the-window)).
- `StitchOwnerAsks` asks the owner what a command may not decide, one question at a time ([README](README.md#a-question-to-the-owner)).
- `StitchProgram` runs the command line program of the app and turns its refusal into words for the person ([README](README.md#the-program-of-the-app)).
- `StitchService` shows and changes the background service through that program ([README](README.md#the-program-of-the-app)).
  - `statusFailure` says why a reading gave no status: the refusal of the program, or the field that its answer lacks.
  - `status(as:)` reads what the program of the app says besides from the same answer.
- `macosMarksSource` draws marks, such as those of agents, into the build, and `StitchMarks` finds them by the name of a program ([README](README.md#marks-of-agents)).
- `StitchState` is `@State` that also builds without Xcode, and `StitchApp.version` the version of the bundle.
- `stitchReading` and `stitchResume` keep the row that a person reads while new ones come in above it ([README](README.md#the-window)).
- `StitchTable` is a long list as a native table that draws only what changed and keeps the row that is read in its place ([README](README.md#a-long-list)).
  - `StitchWatch` shows a part of an `@Observable` state in AppKit when that part changes.
- `StitchFeed` follows a service, again after a lost line and at once after the Mac slept ([README](README.md#what-the-service-says)).
  - `StitchRecords` holds the pages of a journal, and `StitchCleared` what the person has already looked at.
  - `StitchWork` is one thing that a person started, with its end or its reason. `StitchWork.words` says once how the app words an error.
- `macosCheckSources()` gives the checks of an app their base, `StitchChecks`, without a test framework ([README](README.md#checks-and-pictures-of-the-app)).
- `StitchApp.viewer` says who looks at the windows, so that checks and pictures of an app disturb nobody at the Mac ([README](README.md#checks-and-pictures-of-the-app)).
  - `.nobody` is for checks: the windows are open and transparent. `.camera` is for pictures: they are drawn whole.
  - With both there is no Dock icon, and no window takes the keyboard or comes before the others.
- `StitchAccess` asks the person for Accessibility, the screen, the microphone or the camera when the app needs it ([README](README.md#access-to-the-mac)).
  - It opens System Settings at the right list, lays a bar over it that says what to do, and comes back as soon as the app is allowed.
- An installed live app hands its window and the places in its lists to the next build with `leave()`, `take(_:)`, `stitchReading` and `stitchScrolled` ([README](README.md#in-the-installed-app)).

### Changed

- `StitchApp.name` can be read off the main thread, and an app that made its `StitchApp` itself calls `run()` of it.
- `StitchApp.showInDock(as:)` leaves the keyboard where it is when the window does not come for a person, and `StitchApp.hideInDock(afterClosing:)` keeps the icon while another window is open or in the Dock.

## [0.1.2] - 2026-12-25

An app in the menu bar builds on a Mac without Xcode again.

### Fixed

- The files build with the Command Line Tools alone again, without Xcode ([README](README.md)).
  `StitchHover.swift` used `@State`, which the macOS 27 SDK made a macro whose plugin only Xcode has, so an app that took `macosAppSources()` did not compile there, with or without the light under the pointer.
- The first build of an installed app that shows its edits leaves memory when the next one takes over, as every later one did.

## [0.1.1] - 2026-12-24

A menu bar app comes back quietly after a restart, lights up its buttons, and shows every edit while it stays open.

### Added

- `StitchLoginItem` starts the app at login ([README](README.md#after-a-restart)).
  - `startQuietly()` keeps the app in the menu bar after a restart, and turns the login item on at the first start. Without it macOS brings the app back as it was.
  - `state` and `set(_:)` are for a switch in the settings.
- `StitchHoverButtonStyle` lights a button up under the pointer, and `.stitchHover` does it for a control that is no button ([README](README.md#buttons-under-the-pointer)). The shape and the colours are the app's.
- `macosLiveSources()` gives `runMacosAppLive` what a development build needs to show an edit in the running app ([README](README.md#while-you-work-on-it)).
- `macosInstalledLiveSources()` gives `keepMacosAppLive` what the installed app needs to take every edit in the same process and window ([README](README.md#in-the-installed-app)).
  - `StitchLiveApp` is what the app says about itself, and `StitchMenuBarItem` hands its place in the menu bar over.
- `StitchApp` opens its window with `--behind` and leaves the keyboard to the app in front.
- `StitchApp` starts without its window with `--menu-only`, which an update by `installMacosApp` can use; `StitchApp.startedQuietly` tells that to an app with its own delegate.

### Fixed

- `StitchMenuBarItem` opens and closes its panel on macOS 27 also for a press without a mouse, which VoiceOver and scripts send ([README](README.md#the-menu-bar-item)). It was accepted there and did nothing.

## [0.1.0] - 2026-12-23

What every Mac app in the menu bar writes again: a panel that behaves, and a Quit that leaves the item in place.

### Added

- `macosAppSources()` gives `buildMacosApp` the Swift files ([README](README.md)).
  - `StitchMenuBarItem`: a menu bar item with a panel and a context menu.
  - `StitchApp`: the start, the Dock icon and the two ways to quit.
