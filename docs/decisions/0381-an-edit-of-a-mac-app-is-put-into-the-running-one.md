---
title: "ADR 0381 — An edit of a Mac app is put into the running one"
description: "runMacosAppLive replaces function bodies through the Swift runtime, reads the declarations from the compiler, and starts the app again in its place when the shape of the code changed."
type: decision
status: accepted
created: 2026-12-24
updated: 2026-12-24
---

# ADR 0381 — An edit of a Mac app is put into the running one

**Relations:** Serves **I4**, **I8**. Builds on [ADR 0378](0378-the-behaviour-of-a-mac-app-is-swift-in-its-own-package.md).

## Context

A person who watches an agent work on a Mac app saw an edit only after a whole build. Two consuming projects had written a faster way. One compiles what changed and starts the app again: between 6 and 23 seconds for apps of about 150 files on a busy Mac. The other replaces function bodies in the running app, which took 1.2 seconds, and falls back to a new start of 11 to 13 seconds. It read Swift with a parser of its own, and gave up on private and generic types, on several files at once and on views nobody had prepared.

## Decision

1. Both ways are one function. A replacement is tried first; a new start is the answer to everything it cannot do, so a wrong guess costs time and never shows old code.
2. The declarations and their places come from the compiler (`-dump-parse` as JSON). StitchKit has no parser of Swift. Whatever is outside a replaceable body is compared as text and as the compiler saw it, and any difference there is a new start.
3. Bodies are replaced with `@_dynamicReplacement`, in a build with implicit `dynamic` and private imports. These are not documented by Apple for this use; they serve a development build only, and a compiler that changes them leaves the new start.
4. In a live build every view reads the count of replacements. The line is added to a copy of the source, so no view has to be prepared and SwiftUI keeps the state of the window.
5. The part inside the app is one file of `stitchkit-macos` that `macosAppSources()` does not name. A release cannot contain it by accident.
6. The app and the tool talk over a private Unix socket. When the tool ends, so does the app.

## Consequences

- What ran before the edit is not run again: `init`, the start of the app, menus AppKit made once.
- A new start gives the window its place back; what else the app remembers is its own function.
- The library with new code is signed with the developer's certificate, so the hardened runtime stays on.
- The replacement and the choice of the way are tested with recorded answers of the compiler; the whole path is proved on a Mac.
