---
title: Managed in-process sidecar subprocess resource on stitchkit/process
description: Export managedSubprocessResource from stitchkit/process to compose one in-process sidecar child into createApplication over streamNativeCommand with mandatory ownerLoss, active stream draining, readiness gating, exponential backoff, crash-loop breaking, and ActivityProjection publication.
type: decision
status: accepted
created: 2026-12-06 21:26 +04:00
updated: 2026-12-06 23:58 +04:00
---

# 0350 — Managed in-process sidecar subprocess resource on `stitchkit/process`

## Context

`stitchkit/process` (`runNativeCommand` and `streamNativeCommand`) executes finite or streamed POSIX commands, while `stitchkit/service-host` manages OS-level supervisors (`systemd` and `launchd`). A consuming project running a local sidecar binary inside an application head or desktop process (for example a helper binary serving over a Unix domain socket) needs a `ManagedResource` inside `createApplication` that keeps the sidecar subordinate to that single JavaScript process: starting with declared environment isolation, waiting on a readiness probe before downstream resources start or activate, actively draining `stdout`/`stderr` past the 1 MiB stream backpressure threshold, restarting crashes under exponential backoff with a crash-loop circuit breaker, publishing live state into `ActivityProjection`, and killing the child process group without orphans both on graceful shutdown and on abrupt parent `SIGKILL`.

## Decision

### 1. Entrypoint ownership and browser-clean boundary (ADR 0156, ADR 0197)

`managedSubprocessResource` and its schemas/types are exported from **`stitchkit/process`** (`browser: false`), never from `stitchkit/application` (`browser: true`). Importing `stitchkit/application` in browser bundles remains completely node-free. The implementation lives in `packages/core/src/process/managed-subprocess*.ts` and imports application contracts (`ManagedResource`, `ManagedResourceContext`, `ActivityProjection`, `ActivityToken`) strictly via top-level `import type`, adding a type-only `process → application` edge in `import-graph.test.ts` with zero runtime cycles.

### 2. Invariant I11 boundary — one process, not deploy infrastructure

`managedSubprocessResource` is an **in-process `ManagedResource`** scoped strictly to one `createApplication` instance. It is not OS service supervision, a cross-process scheduler, or deploy infrastructure:

- `group: 'own'` and `ownerLoss: 'terminate'` are mandatory and cannot be overridden by command specs (`ManagedSubprocessCommandSpecSchema` is `.strict()` and refuses supervisor-owned keys by name). If the parent process dies via `SIGKILL`, the package-owned guard immediately sends `SIGKILL` to `-pgid`.
- `envPolicy` defaults to `'declared-only'` (I12).
- `stop.target` defaults to `'leader'` so the owner-loss guard stays alive throughout `graceMs`, forwards the graceful signal to the target, mirrors its exit status, and still executes `SIGKILL` over `-pgid` at the end of grace or on `killOn`.
- Detached OS services (`launchd`/`systemd`) remain in `stitchkit/service-host`.

### 3. Application kernel lifecycle, readiness gating, and three-signal separation

- `start(context)` returns `{ value: handle, ready, completion }` with a concrete return type so `context.use(resource)` infers `ManagedSubprocessHandle`.
- Initial startup reports `degraded` until `ready` resolves, runs `waitForSubprocessReadiness` sequentially (racing `onLeaderStarted` and `readiness.probe` against early child exit, `context.signal`, and finite `timeoutMs`/`probeTimeoutMs`), and reports `healthy` only once ready. Because `createApplication` awaits `ready` in `startEach` before downstream `dependsOn` resources start and before `activateEach` runs, both dependency ordering and `activate()` readiness gating hold.
- Three distinct signals avoid premature termination during shutdown:
  1. `start`'s `context.signal` (`startupAbort`/`restartAbort`) cancels only initial startup/readiness and is detached once `ready` settles.
  2. `supervisionAbort` is aborted in `stopAdmission`/`drain`/`close`/`force` to halt restarts, backoff sleeps, and the stability timer without killing the live sidecar while downstream dependants drain.
  3. Per-attempt `stopAbort` + `killLink` (`forceAbort` + per-attempt `killAbort`) govern `close(context)` (which clamps `stop.graceMs` to `context.deadlineAt` via `scheduleAt`) and `force(context)`.
- `completion` settles **only** when the crash-loop breaker opens in-life (never on planned `close()`, `force()`, or `application.restart()`), preserving clean subtree restarts (ADR 0157).

### 4. Concurrent stream draining, crash-loop breaker, and observability

- Both `stdout` and `stderr` from `streamNativeCommand` are actively drained concurrently on spawn: when `onOutput` is omitted, both streams are cancelled immediately in O(1); when `onOutput` is provided, raw `Uint8Array` chunks are read concurrently with isolated error handling (`onError`) so > 1 MiB output never blocks the child and a throwing or hung observer cannot stall shutdown.
- `onLeaderSettled` captures `exitCode`/`signal` before pipe draining, paired with a finite `drainTimeoutMs` default (`1_000` ms).
- Unexpected exits (including `exitCode: 0`) and failed respawn attempts (command factory throws, spawn failures, readiness timeouts) increment both a monotonic `windowMs` sliding window and `consecutiveFailures` (which reset only after `stableAfterMs` of healthy running alongside `backoff.reset()`). Opening the breaker transitions to `state: 'failed'`, `breakerOpen: true`, fails the `ActivityProjection` token, reports `unhealthy`, and rejects `completion` with cross-chunk branded `ManagedSubprocessError('CRASH_LOOP_OPEN')`.
- `pid` in `ManagedSubprocessSnapshot` and `ManagedSubprocessReadinessProbeContext` is explicitly documented as the group-leader PID reported by `onLeaderStarted` (the package guard under `ownerLoss: 'terminate'`, per I13).

## Consequences

- Consuming applications mount local sidecar binaries directly inside `createApplication` with typed `context.use(...)` handles, Unix-socket/custom readiness gating, crash recovery, `ActivityProjection` visibility, and orphan-free `SIGKILL` cleanup without hand-rolling supervisor loops.
- `stitchkit/application` stays 100% browser-clean (`check-browser-clean` passes).
- Every timer option is bounded by `MAX_TIMER_MS` (or a tighter domain limit) directly in Zod schemas and accounted for in the timer gates.
