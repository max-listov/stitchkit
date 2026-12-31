---
title: "ADR 0436 — The extensions of an app are built with it"
description: "buildMacosApp compiles widgets and other extensions into the app and signs them first; keepMacosAppLive takes the same description, and an edit of an extension is a new build of the app."
type: decision
status: accepted
created: 2026-12-30
updated: 2026-12-30
---

# ADR 0436 — The extensions of an app are built with it

**Relations:** Builds on [ADR 0384](0384-an-edit-arrives-in-the-installed-app-as-a-new-build.md). Serves **I8**, **I9**.

## Context

A widget is a program that macOS starts for an app. It stands in `Contents/PlugIns/<name>.appex`, with a description and a signature of its own. `buildMacosApp` could put only single files beside the main program. A consuming project added its widgets after the build and signed again. `keepMacosAppLive` replaces the installed app with a build of its own, which had no widgets, so they would have gone from the desktop.

## Decision

1. `extensions` of `buildMacosApp` describes each one by its Swift sources, its extension point, further `Info.plist` entries and its entitlements. It is compiled for the processors of the app and in its configuration, and signed before the app.
2. What macOS passes over in silence is refused before the build: an identifier that does not begin with the one of the app, entitlements without the sandbox, two programs with one name. Without entitlements an extension gets the sandbox alone. `CFBundleSupportedPlatforms` is written for the same reason: without it macOS does not list the extension.
3. An extension whose sources import `AppIntents` gets a description of its intents, `Metadata.appintents`. macOS performs the press of a button by it. A consuming project saw a widget without one: the button was drawn, took the press and did nothing. Xcode writes it in its own builds, with a tool that only Xcode has, from what the compiler says of some types. A Mac without that tool is refused the build, for a dead button would be passed over in silence. An extension without intents needs no Xcode.
4. `keepMacosAppLive` takes the same description. An edit of an extension replaces the app and starts it again: macOS starts the extension from its file, so nothing can be loaded into it.

## Rejected

- **Building without the description where Xcode is missing.** The build would be green and every button in the widget dead.
- **A finished `.appex` as a path.** Its version, its processors and the oldest macOS have to be those of the app, and the live build would not know its sources.
- **Any folder for `PlugIns`.** The rules above could not be checked, and a widget that macOS does not take is only missing from the list.
