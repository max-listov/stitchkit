---
title: "ADR 0378 — The behaviour of a Mac app is Swift in its own package"
description: "stitchkit-macos ships Swift files for the panel of a menu bar item and for quitting; it has no look, and the core only builds, signs and installs what an app compiles."
type: decision
status: accepted
created: 2026-12-23
updated: 2026-12-23
---

# ADR 0378 — The behaviour of a Mac app is Swift in its own package

**Relations:** Serves **I4**, **I8**. Builds on [ADR 0313](0313-service-host-macos-signed-bundles-and-launch-services.md).

## Context

Five consuming projects have an app in the menu bar. The code that opens its panel, places it on the screen and closes it is the same in all five, almost line for line, and so is a Quit that closes the window and leaves the item. It is the hard part: focus without activating the app, clicks that arrive only as global events, and a tracking session that macOS 27 owns and earlier systems do not have. Each correction was made five times.

The first draft put this Swift into the core as TypeScript strings, beside the generated Swift client. An editor sees a string there, and the core of a contract framework would carry windows of one operating system to every server that installs it.

## Decision

1. The code is a package of its own, `stitchkit-macos`, made of `.swift` files. Its one TypeScript function names their paths, and `buildMacosApp` compiles them into the app's own module. There is no Swift package manager and no second way to deliver the files.
2. It holds behaviour only: when the panel opens and closes, where it stands, who may end the app. The background, the edge, fonts, colours, icons and buttons are the app's, and a test refuses them in the sources.
3. A part enters when several apps already have the same code. Notices and running the app's own program were written and taken out again: each app had its own version, and little of it was shared.
4. The core keeps what makes an app out of any sources: building, signing, installing, the service and the generated client.
5. The Swift files are compiled and run by one job on a Mac. A session that only the SDK of macOS 27 knows stands behind a compiler condition, so an app can also be built with the SDK before it; it then uses the path of the earlier systems.

## Consequences

- An app that wants another behaviour writes its own. Nothing in the core or in the generated client needs this package.
- All files compile together. A name that begins with `Stitch` belongs to these files or to the generated client, and a test keeps the two apart.
- Changes to the Swift files cannot be proved on Linux.
