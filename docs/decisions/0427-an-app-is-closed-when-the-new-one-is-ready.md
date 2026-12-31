---
title: "ADR 0427 — An app is closed when the new one is ready"
description: "installMacosApp copies and verifies the new app before it closes the running one, and starts it before the leftovers are removed; replaceAppBundle gives both moments to its caller."
type: decision
status: accepted
amends: ["0352"]
created: 2026-12-29
updated: 2026-12-29
---

# ADR 0427 — An app is closed when the new one is ready

**Relations:** Amends [ADR 0352](0352-macos-bundle-swap-launchservices-and-test-isolation.md) (the order of a replacement gains two moments of the caller). Serves **I8**.

## Context

`installMacosApp` closed the running app first and then copied the new one, verified it, exchanged the two and tidied up. A consuming project measured an update: from the end of the old process to the request to start the new one 0.6 s went by, and the person saw an empty place. The copy and the first check do not depend on the running app.

A copy that failed its check was found after the app had been closed, and it stayed closed.

## Decision

1. `replaceAppBundle` calls `beforeSwap` when the candidate is copied and verified, right before the exchange. What it throws reaches the caller unchanged, and nothing is replaced.
2. It calls `afterSwap` when the new bundle is in its place, verified and registered, before the work folder and the leftovers of killed installations are removed. What it throws does not take the new bundle away.
3. `installMacosApp` closes the running app in the first and starts the new one in the second.
4. The check in place asks whether the folder there is the one that was checked, by its device and inode. The exchange renames a folder and changes no byte of it. Only another folder is verified in full.
5. Which processes run the app is read before they are asked to quit, and once more while they do. The end of the app does not wait for that second reading: asking the system about a known process is quick, reading the table of all took 0.08–0.12 s.
6. When the exchange or the check in place fails after the app was closed, the previous one is started again if `open` was asked for. The error stays the one of the replacement.
7. The native module of the exchange is loaded before `beforeSwap`. In the first of five measured updates the exchange took 228 ms instead of 3–6 ms, which fits macOS checking a module it had not seen. A module that cannot be loaded is a refusal while the old app still runs.
8. The order in LaunchServices stays that of ADR 0352: the displaced bundle is forgotten and removed before the new one is registered.

## Consequences

- An app that does not quit is found after the copy, so this refusal comes later than before.
- The time a person waits now holds the exchange, the registration and the start. With the order alone it was 0.35–0.48 s for an app of 84 MB on a busy Mac, and 0.2 s of that was the full check in place.
- A byte that changes in the checked copy while the old app quits is found by macOS at the start and not by the installer. The copy lies in a folder of the same account that owns the app in its place.

## Rejected

- **Starting the copy once before the running app is closed,** so that macOS has checked its files already. New code would run beside the old one and work with the same data.
- **Leaving out the check in place.** It is what brings the previous app back when the exchange went wrong.
- **The full check after the start.** A refusal would have to close an app the person already sees.
