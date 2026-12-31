---
title: "ADR 0435 — A Mac service may run from time to time"
description: "createMacosService takes a schedule in the place of ready: launchd holds the job, and there is no process between two runs."
type: decision
status: accepted
created: 2026-12-30
updated: 2026-12-30
---

# ADR 0435 — A Mac service may run from time to time

**Relations:** Builds on [ADR 0385](0385-the-processes-of-a-service-are-links-beside-its-app.md). Serves **I8**, **I9**.

## Context

`createMacosService` knew one kind of service, which runs all the time and answers `ready`. A consuming project cleans its caches once an hour. It kept a service alive for that, two processes and about 30 MB, or had to write the definition for launchd by hand and lose the signed app, the names and the way back.

## Decision

1. `schedule: { everySeconds, atLoad? }` stands in the place of `ready` and `readyTimeoutMs`. The two kinds have two types, and a call with both is refused.
2. `install` ends when launchd has the job with the right program. It does not wait for a run: that may be an hour away, and how it ends is no matter of the installation.
3. `running` keeps its meaning, a process now. `isCurrent` is `true` while launchd has the job, because the next run takes the program that stands there.
4. Whether a definition has a schedule is read from the definition itself. So a service can change from one kind to the other, and the way back starts the earlier one as what it was.
5. A time of the day is left out until a product needs one.

## Rejected

- **A `ready` that answers at once.** Everything that waits for a process would still wait, and the earlier service would be called lost because it does not run.
- **A function of its own.** It would repeat the app, the names, the owner checks and the way back.
