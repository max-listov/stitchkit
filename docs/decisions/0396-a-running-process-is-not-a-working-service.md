---
title: "ADR 0396 — A running process is not a working service"
description: "ready of a service is not told the PID of the service, only owns, so an installation cannot take a build that starts and says nothing for a good one."
type: decision
status: accepted
created: 2026-12-25
updated: 2026-12-25
---

# ADR 0396 — A running process is not a working service

**Relations:** Serves **I8**, **I9**. Extends [ADR 0385](0385-the-processes-of-a-service-are-links-beside-its-app.md).

## Context

`install` keeps the build from before until the new one answers `ready`, and brings it back when that does not happen. `ready` was told the PID of the service. One consuming project answered `current` as soon as there was one. A build that started and then did nothing passed as a good one, and the build that worked was removed.

The same PID misled in another way. Under a launcher it is the PID of the launcher, not of the program that answers. Two projects compared it with the answer, saw a difference and wrote their own search for the parent of a process.

## Decision

**`ready` gets a signal and `owns`, and no PID.** The PID has to come out of the answer, so there has to be an answer. `await owns(answer.pid)` tells the service from a stranger, also behind a launcher.

A service without a socket of its own is asked where its work arrives, for example at the service that receives it.

## Rejected

- **A description of the question instead of a function:** a socket or a port, a path and the build. One of the services has no door of its own, and the projects tell an outdated build in different ways: by a version, or by the time it started. The function would have to stay beside it.
- **To judge what a function looked at.** It cannot be seen from outside.
- **One installation of several services, which brings all of them back together.** One consuming project has two services that are updated together. It keeps each build in a directory of its own, so going back is one more `install` of the build from before. When a second project has the same, this is decided again.

## Consequences

- A `ready` that reads `pid` no longer compiles. The [migration](../guide/upgrading.md) is one line.
- A project can still answer `current` without asking anybody. It then has to write exactly that.

## Verification

`packages/core/tests/service-host-systemd-service.test.ts` installs a build that starts and says nothing on a real systemd: the installation fails, and the earlier build runs again. `packages/core/tests/service-host-macos-move.test.ts` proves `owns` for the launcher, for the program it started and for a stranger.
