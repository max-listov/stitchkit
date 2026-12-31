---
title: "ADR 0431 — A running service may take its new config in place"
description: "startConfigReloader offers a changed config to the running handle, which takes it or asks for a restart; an update that fails always ends in a restart."
type: decision
status: accepted
amends: ["0312"]
created: 2026-12-30
updated: 2026-12-30
---

# ADR 0431 — A running service may take its new config in place

**Relations:** Amends [ADR 0312](0312-daemon-reloader-event-loop-delay-and-lock-diagnosis.md), the config reloader. Serves **I8**, **I9**, **I10**.

## Context

`startConfigReloader` knew one way to apply a change: stop the handle and start another. A consuming project keeps terminals and streams open through its service. It counted 28 restarts in one day on one machine, most of them for a line that concerned nobody who was connected, and each one closed every connection.

## Decision

1. `update(handle, { next, previous, signal })` is optional. It answers `applied` or `restart`. Only the service knows which of its fields it can change while it runs, so the reloader does not compare configs.
2. After `applied` the new config and its digest are the active ones, for the status and for a later rollback.
3. An `update` that throws or passes `updateTimeoutMs` is reported with the phase `update`, and the handle is restarted with the new config. The previous config is never kept: the change may take rights away, and a handle that took half of it would serve on under a digest that is not true.
4. When such a handle cannot be stopped either, `activeDigest` is `null`. The previous config, written back to the file, is then a change like any other and not a reason to do nothing.
5. The handle stays the active one while it updates, so a shutdown that comes meanwhile waits for the answer and stops it, whatever the answer is.
6. `updateTimeoutMs` has a default of its own, 10 seconds. The one for `start` is 30, and that is long for a right that was taken away.

## Consequences

- A service without `update` works as before.
- `ConfigReloaderPhase` has one value more. It is reported only to a service that gives `update`.
- An `update` that ignores its signal can still run when `stop` is called for the same handle.

## Rejected

- **`next` and `previous` as two positions.** Both are the same type, and a service that swaps them grants what it should take away.
- **Keeping the previous config after a failure.** It keeps connections open at the price of point 3.
