# Changelog

## [Unreleased]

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
