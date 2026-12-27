# Changelog

## [Unreleased]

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
