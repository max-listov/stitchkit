---
title: "ADR 0380 — The app of a service is not in the list of apps"
description: "createMacosService keeps the app of a service in ~/.local/libexec, moves it there from an earlier place, and lends its rights only to a program of the same developer."
type: decision
status: accepted
created: 2026-12-24
updated: 2026-12-24
---

# ADR 0380 — The app of a service is not in the list of apps

**Relations:** Serves **I4**, **I8**. Builds on [ADR 0313](0313-service-host-macos-signed-bundles-and-launch-services.md).

## Context

macOS keeps the name, the icon and the rights of a program with a signed app, so a service that needs the local network or the microphone has one. Consuming projects put it beside their real app in `~/Applications`, and Spotlight and the list of apps showed the product twice. `LSBackgroundOnly`, `LSUIElement` and the hidden flag of a file do not change that; it was measured on macOS 27.2.1.

A released service also could not have such an app without Apple's tools on the person's Mac: the launcher had the path of the program compiled in, and that path begins with a home directory nobody knows at the time of the release.

## Decision

1. The app of a service stands at `~/.local/libexec/<name> Service.app`. There is no option for another place: every product is installed, checked and removed the same way.
2. macOS does not search a hidden directory, so `install` registers the app with LaunchServices each time, and `app()` tells whether it is known.
3. `install` moves a service from an earlier place. The place is its own when the app there has the same bundle identifier and Team ID, or when the caller named the program and it is signed by the same developer. The label and the path alone prove nothing. The old app is removed after the new service has answered; before that, a failure starts the old one from its own definition again.
4. An app is removed only when it has the identifier of the service and no other launchd job runs from it. The app of the person never is.
5. A launcher can be built once for every Mac. The program is its first argument, and it starts only one that is signed by its own developer or by one that was named when it was built. It asks about the suspended process and not about the file, which could be replaced in between.
6. The launcher drops the variables that make a runtime or the loader run other code. A signature says who made a program, and `BUN_BE_BUN=1` makes a signed program run any file.

## Consequences

- A service with an app is described by the name of its product; a path written by hand is a migration step.
- A program that runs in an interpreter of another developer has to name that developer. The rights of the app then belong to every script the account can write, which the guide says.
- What a program reads by itself is beyond the launcher: a compiled Bun program loads `bunfig.toml` from its working directory unless it was compiled without that.
- The signature check and the move are proved on a Mac only; the tests here use a model of its commands.
