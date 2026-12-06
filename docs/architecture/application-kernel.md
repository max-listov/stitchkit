---
title: Managed application kernel architecture
description: Current process-local resource, readiness, shutdown, revision wake-up, schedule, projection and provider-adapter model.
type: architecture
status: active
created: 2026-08-23
updated: 2026-12-06 12:28 +04:00
---

# Managed application kernel architecture

The application kernel composes resources that live in one process. It extends
the existing managed-server and process-signal primitives; it does not replace
their transport state machines or add a worker control plane.

## Ownership boundary

| StitchKit owns | Application/provider owns | Deployment plane owns |
|---|---|---|
| resource graph and lifecycle | durable records and recovery | process registration and placement |
| readiness and health projection | business health probes and effects | PM2/systemd/Docker control |
| process-local admission leases | distributed leases and idempotency | boot/restart/resource policy |
| finite revision wake-ups | durable change logs and replay | cross-process notification delivery |
| bounded drain and close ordering | ORM transactions and queue claims | host logs and fleet aggregation |
| ephemeral periodic timers | cron/timezone/backfill semantics | scheduled units and external cron |
| aggregate operational snapshots | provider payloads and product metrics | monitoring backend/dashboard |

The boundary is mechanical: anything that must survive a process restart or
coordinate replicas requires application-owned durable state. Anything that
starts, places or replaces the process belongs to deployment tooling.

Optional bounded local diagnostic evidence follows the same boundary. The
[diagnostic journal](./diagnostic-journal.md) owns one process-local FIFO writer and finite file
generations; it is neither canonical application state nor a durable log.

## Application state

`createApplication` creates one state machine that cannot be restarted as a
whole: once it reaches `failed` or `stopped` it is finished, and a new
application is constructed instead. Individual resources are a different
question — see [resource subtree restart](#resource-subtree-restart).

| Current | Action | Next | Required effect |
|---|---|---|---|
| `created` | `start()` | `starting` | validate the whole DAG before invoking a resource |
| `created` | `shutdown()` | `stopping` | close admission and return one terminal chain; no drain/resource is fabricated |
| `starting` | all required resources ready | `ready` | publish top-level readiness with application admission still closed |
| `starting` | required start/readiness failure | `failed` | roll back every attempted resource |
| `starting` | `shutdown()` | `draining` | cancel startup and roll back attempted resources |
| `ready` | activation completes | `ready` | open application admission only after every required activation succeeds, then run `afterActivate` hooks in dependency order before `start()` resolves |
| `ready` | required activation or `afterActivate` failure | `failed` | close readiness/admission immediately and roll back every attempted resource |
| `ready` | optional resource failure | `ready` | health becomes `degraded` |
| `ready` | required resource completion failure | `ready` | readiness/admission false, health `unhealthy`; no auto-shutdown/restart |
| `ready` or `failed` | `shutdown()` | `draining` | return the one cached shutdown promise |
| `draining` | grace settles or force begins | `stopping` | close/force resources under the shared deadline |
| `stopping` | cleanup completes | `stopped` | retain complete cleanup truth in the result |
| `stopping` | cleanup remains incomplete | `failed` | retain every phase failure in the result |
| `failed` or `stopped` | `start()` | unchanged | reject; construct a new application instead |
| `ready` | `restart({ resourceId })` | `ready` | replace that resource and its transitive dependants; the rest of the graph and the epoch are untouched |
| any other lifecycle | `restart({ resourceId })` | unchanged | refuse with a reason; no resource is touched |

Concurrent `start()` calls observe one start chain. Concurrent `shutdown()`
calls observe one shutdown chain. Shutdown wins a race with startup: no later
readiness callback can reopen admission or activate a schedule.

Health is derived separately:

- `unknown` before required readiness is known;
- `healthy` only when lifecycle is `ready` and every declared resource is
  healthy;
- `degraded` when lifecycle is `ready` and an optional resource is unavailable
  or unhealthy; and
- `unhealthy` when a required resource fails. Lifecycle independently removes
  readiness during drain/stop even if the remaining resources are still healthy.

Required resources cannot depend on optional resources. A failed dependency
blocks its dependants even when the failed dependency itself is optional.

### Resource subtree restart

`restart({ resourceId })` is the one operation that replaces part of a running
graph. The affected set is the named resource plus every resource that
transitively depends on it, computed from the already-resolved topological order.

| Phase | Order | Effect |
|---|---|---|
| close | reverse dependency order | `stopAdmission` → `drain` → `close` on each attempted, unclosed resource |
| erase | — | the generation's record returns to *registered, never started*, and its published value is removed from the graph |
| start | dependency order | the same `startEach` a full startup runs |
| activate | dependency order | the same `activateEach` a full startup runs, with admission closed while a required subtree restarts |
| afterActivate | dependency order | the same `afterActivateEach` a full startup runs, once admission is accepting |

Three properties are load-bearing.

**The dependants go down with it.** A dependant holds what the resource
published; leaving it running leaves it holding a closed generation, which fails
at the first call rather than at the restart.

**The published value is erased, not overwritten.** When the new generation
publishes a value the `set` covers it; when it publishes nothing — a resource
that publishes conditionally, or one whose restart failed — nothing covers it,
and a dependant would otherwise `use()` a closed resource. Erasing means it is
refused instead.

**The record goes back to registered, not closed.** Left marked closed, the
resource comes back up and is then skipped on the way down: a live generation the
shutdown believes it has already dealt with. `failures` and `everHealthy` do
survive — they are the process's history, and the shutdown report is where a
failure that was later restarted away is still visible.

Restarts are serialised against each other and refused during shutdown, before
readiness, and for an unknown id. Two live generations of one resource is the
outcome this exists to make impossible; a refusal touches nothing and is not a
failure. A failed restart leaves the old generation closed and the new one
absent, which is what the snapshot then reports; the failed attempt is still
closed on the way down, the same treatment a startup failure gets.

The process `epoch` does not move: the process did not restart.

→ [ADR 0154](../decisions/0154-the-unit-of-a-restart-is-the-subtree.md).

## Resource model

`defineManagedResource` declares a stable ID, required/optional policy and
dependencies. DAG validation fails before any start for duplicate IDs, missing
dependencies, cycles and required-to-optional edges. Independent nodes use
declaration order as the stable topological tie-breaker.

The public resource state stays deliberately small:

```text
registered ─start─▶ starting ─ready─▶ ready
                    └─failure──────▶ failed
attempted ─shutdown─▶ stopping ─close─▶ stopped
                              └─failure─▶ failed
```

`activate`, `afterActivate`, `stopAdmission` and `drain` are ordered lifecycle phases, not extra
public resource states. This keeps the snapshot bounded while the shutdown
result preserves phase-specific failure codes.

Once start or activation is invoked, the resource is *attempted*. Attempted
resources must tolerate cleanup after a rejected or aborted start. Readiness is
an observed promise/state, not an assumption that `start()` returning means a
background loop is healthy. Optional long-lived completion is observed from
the moment it is created:

- rejection before readiness is a startup/readiness failure;
- rejection after readiness fails a required resource or degrades an optional
  one; and
- settlement during shutdown is recorded but cannot start a second cleanup
  chain.

Resource health reporting is explicit; the kernel does not poll providers or
invent probe intervals. Raw error causes go only to the configured internal
error/event sink. Public snapshots use bounded framework reason/status codes.

## Admission and drain

The application admission gate returns an idempotent operation lease. Acquiring
a lease is atomic with checking admission; releasing it twice is harmless.
Every accepted lease contributes to the application drain count. Provider and
domain resources may also keep narrower in-flight accounting, but they must not
admit new work after their `stopAdmission` phase.

Shutdown is a two-budget transaction:

```text
t0                              graceDeadlineAt              forceDeadlineAt
│ stop admission ─ drain ─ close │ force remaining resources │ terminal result
```

The deadlines are timestamps, not per-hook durations. Slow early cleanup
therefore consumes the same budget available to later cleanup. A second process
signal aborts the current grace chain and begins force on that same shutdown;
it never calls `shutdown()` again with a disconnected signal.

The application result contains application admission counts and per-resource
cleanup outcomes. It never manufactures HTTP request or WebSocket counters.
`managedServerResource` retains the real server shutdown promise: it starts the
existing shutdown once and every later phase awaits that exact promise.

## Revision wake-up

`createRevisionSignal` announces that an application-owned process-local fact is
newer. It retains no fact or event payload: the application changes canonical
state first and then calls `advance()`. One advance increments a safe-integer
revision and broadcasts it to every older waiter.

The cursor comparison is the ordering boundary. `wait(after)` answers
immediately when the current revision is newer, parks only when it is equal and
rejects a future cursor. Therefore a change between reading the revision and
registering the wait cannot be lost.

`maxWaiters` is a hard retained-memory count bound. Timeout, abort, close and
capacity settle as typed outcomes with the revision observed at that point.
Every parked wait has one cleanup path for its timer, abort listener and set
membership. Close is terminal and idempotent; an advance after close reports
`closed` without moving the revision.

The signal is not a managed resource by itself. It is a synchronous child of
the resource that owns the changing fact, and that resource closes it during
teardown. It carries no readiness, health, dependency or async startup state
that would justify a second resource identity.

## Managed schedules

`createManagedSchedule` produces an ordinary managed resource. Construction and
startup prepare the schedule, but its timer arms only after the application has
reached top-level readiness. Cadence is fixed-rate from the monotonic activation
anchor; wall-clock values are used only for snapshots.

Overlap is explicit:

| Policy | Due tick while work is active |
|---|---|
| `skip` | record a skipped tick; never overlap |
| `queue-one` | retain one non-admitted successor; additional ticks coalesce |
| `parallel` | admit up to `maxConcurrent`; overflow skips |

`continue` observes a run failure and leaves future ticks armed.
`stop-schedule` cancels future and queued ticks while allowing already admitted
executions to settle. Shutdown always cancels future ticks before drain; a
queued-one successor was not admitted and is discarded. Running callbacks see
the application shutdown signal, which aborts only when the shared chain is
forced.

`wake()` is the owner's request for one run now. It never starts work while the schedule is not
accepting (before activation, after `stop-schedule` or shutdown) and is not remembered then. While
accepting it sets one pending run, begun after the caller's tick; further calls coalesce into it,
including when every slot is busy, under all three overlap policies. The pending run starts as soon
as the overlap policy admits another run, and a timer run that starts first absorbs it. A woken run
counts, reports and obeys `errorPolicy` exactly as a timer run, and the fixed-rate grid is not
shifted by it.

There is deliberately no durable cursor, missed-run replay, automatic retry,
leader election, cron parser, timezone policy or cross-process mutex.

## Operational projection

`createActivityProjection` aggregates process-local activity by declared kind
and stage. Runtime operation tokens are anonymous and never serialize. A
terminal transition is idempotent; aggregate counts remain consistent under
concurrency.

Every snapshot is independently useful. `ApplicationSnapshot` contains stable
application/resource identity, process epoch, monotonic revision, timestamps,
lifecycle, health, readiness and admission counters. `ManagedScheduleStatus`
contains bounded timer state and counters. `ActivitySnapshot` contains its own
epoch/revision/timestamps and bounded aggregate
active/queued/completed/failed counts by declared stage. Consumers may publish
these absolute records together, but StitchKit does not fabricate one merged
monitoring model.

It cannot contain item IDs, provider updates, tenant IDs, secrets, arbitrary
runtime messages or generic metadata bags. Declared IDs are configuration, not
runtime payload.

`createApplicationSnapshotSink` has one write in flight and one replaceable
pending value. Revisions 2…100 may coalesce while revision 1 is blocked, but
revision 100 remains deliverable and revision 2 cannot later overwrite it.
Activity-projection subscribers receive the current snapshot on attachment and
may feed that sink. Sink failure is isolated from application work and is
visible through sink status/drain truth.

Lifecycle events are separate sanitized observability facts. They help an
operator explain transitions, but canonical state is never reconstructed from
them.

`createApplicationOperationalHandlers` is only a Fetch-clean projection of the
same application snapshot and probe rules: status remains readable, readiness
tracks admission-capable readiness and liveness excludes failed/stopped
lifecycle. It retains no route state.

The isolated `stitchkit/application/opentelemetry` adapter accepts an injected
Meter and registers observable gauges over absolute values. Each collection
pulls and validates the current application, activity or schedule snapshot.
There is no merged envelope, revision cursor, replay cache, exporter, SDK
lifecycle or polling loop. Callback removal is exact and idempotent. Only
bounded declared IDs and framework states become attributes; process epochs,
revisions, timestamps, failures and product/provider identity do not.

## Optional grammY adapter

Only `stitchkit/application/grammy` resolves grammY. Both factories accept an
already-created bot; neither reads a token or environment variable.

`grammyPollingResource` starts grammY polling as an immediately observed
background promise. `onStart` settles resource readiness. A polling rejection
before or after readiness is observed and projected without an unhandled
rejection; one after readiness that the application did not ask for is reported
once to `onEnded`.

Updates are admitted by batch through a transformer installed once per bot on
`getUpdates` — the one call that moves grammY's offset. Before a long poll it
waits on `context.admission.acquireWhenAccepting`; a non-empty answer is
returned to grammY only with one admission lease held for the whole batch, and
that lease is released by the next `getUpdates`, which grammY sends only after
handling the batch sequentially. A batch the application will not admit is
never returned: the request fails with an abort and the offset stays. Shutdown's
`stopAdmission` waits for the batch in hand (bounded by the grace signal) before
`bot.stop()`, whose confirming `getUpdates` carries no signal and so passes the
gate. Kernel shutdown then waits for no lease the batch still holds.

`grammyBotResources` composes the optional `telegram-configuration` resource
(the application's `configure`, e.g. `setMyCommands`) and `telegram-polling`
with those stable ids, both after the bot's `dependsOn`.

`context.admission` exposes `acquire` and `acquireWhenAccepting(signal)` from
the kernel admission. The waiter retries on the next snapshot publication, in a
microtask so it never admits from inside a publication, and settles exactly
once; it rejects with the signal's reason, or `ApplicationAdmissionError` once
shutdown was requested or the lifecycle is `failed` / `stopped`.

`createGrammyWebhookResource` initializes the bot and wraps provider-owned
update handling with resource-local admission and drain. It does not host HTTP,
parse Telegram requests, own webhook registration or retain update payloads.
An update admitted before shutdown may finish; one arriving after admission
closes is rejected by the resource.

Commands, middleware, `bot.catch`, retry plugins, outbound messages, durable
inboxes and update idempotency remain with grammY and the application.
