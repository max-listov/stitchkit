---
title: "ADR 0384 — An edit arrives in the installed app as a new build"
description: "keepMacosAppLive makes the installed app a library in a small program, loads each build beside the one that runs and hands the window over; every library is signed by the developer, and the hardened runtime stays on."
type: decision
status: accepted
created: 2026-12-24
updated: 2026-12-24
---

# ADR 0384 — An edit arrives in the installed app as a new build

**Relations:** Serves **I4**, **I8**. Builds on [ADR 0381](0381-an-edit-of-a-mac-app-is-put-into-the-running-one.md) and [ADR 0378](0378-the-behaviour-of-a-mac-app-is-swift-in-its-own-package.md).

## Context

`runMacosAppLive` shows an edit in an app of its own. The person looks at another one: the installed app with their own data. Two consuming projects solved that in the same way, and three more were waiting for it.

New function bodies in the running app are the faster way, but another shape of the code needs a new start. That is fine for a window with made-up data and not for the app a person is working in.

## Decision

1. In this mode the program of the app is a small host. The app is a library, compiled for debugging, only what changed. The host loads a new build beside the one that runs, and the new one takes the window and the menu bar item over. The process stays.
2. The two builds share no type, also when the names are equal. Only plain values and objects of macOS go across, as a dictionary, and only the app knows which. It is one protocol, `StitchLiveApp`.
3. The new build reads its data while the old one is on screen, and takes over when no button is pressed, no word is being typed, and no sheet, dialog or panel is open.
4. The hardened runtime stays on, and every library is signed with the Developer ID of the app. One of the two projects had turned it off. macOS then loads any library into an app that holds the person's rights, and a service that checks the signature of its app would trust it.
5. The host and the tool talk through two files in a folder that the app names in its `Info.plist`. The app needs no tool: it runs without one, and without the folder it has the build it was installed with.
6. It is another function than `runMacosAppLive`. One runs an app for the time of the call, the other changes an installed app and leaves it changed.

## Consequences

- A build stays in memory until the app ends. macOS takes a path it has loaded for the same library, so every build has a path of its own.
- Another icon, `Info.plist`, helper or host needs one new start.
- What a build forgets to end in `leave` goes on beside the next one: a timer, a connection, an observer.
- The app is not optimised in this mode. An ordinary install puts the ordinary app back.
