---
title: "ADR 0439 — Whoever changes something tells of it"
description: "The config reloader, the watch hub, change subscriptions, the directory inbox, the notification outbox, the log of a service and the shutdown of a server have no timer that asks whether something is new. What can be missed is read once, when the source is back."
type: decision
status: accepted
amends: ["0208", "0312"]
created: 2026-12-30
updated: 2026-12-30
---

# ADR 0439 — Whoever changes something tells of it

**Relations:** Amends [ADR 0208](0208-change-hints-reconcile-owned-reads.md), [ADR 0312](0312-daemon-reloader-event-loop-delay-and-lock-diagnosis.md). Serves **I8**, **I9**, **I10**, **I12**.

## Context

`startConfigReloader` read its config every two seconds. `createWatchHub` and `changeSubscriptionResource` had an interval that read everything again in case a notification was lost, and for a subscription it was required. `createDirectoryInbox` read its directory and `createNotificationOutbox` its state every second. `keepServiceLogShort` looked at the log every minute, and a server that stopped looked every five milliseconds whether its last request was over.

Such a timer costs twice. A process that has nothing to do is woken all day, and a change waits for half of the interval on average. The interval against lost notifications has a third cost: it hides that a source loses them. The program works, only late, and nobody looks for the reason.

## Decision

1. Whoever changes something tells of it, and the reader reads then. There is no timer that asks whether something is new, and none for safety beside the notifications.
2. What could be missed is read once, at the moment when it could have been: at the start, when a connection is open again, when the machine woke. Watching begins before the first read, so nothing falls between the two.
3. A source of a config has `watch` beside `read`, and it is required. A source that cannot tell says so with an empty function, and its owner calls `triggerReload`. Were it optional, such a source would never be read again, and nobody would see why.
4. `watchFile` of `stitchkit/files` tells of a file on this machine. It listens to directories, because a listener on the file stays with the old one when a new one takes its name: to the one of the file and to the one above, for a Mac does not tell who listens to a directory that this directory was renamed. A product measured it: a directory replaced by two renames was told in 0 of 5 trials, and in 5 of 5 by a listener of the directory above. The price is that what else changes there wakes the process. A Mac also tells of a directory under its own name for what is made in it. An inbox that locks its state beside its entries heard of itself that way and looked some 79 times in a second, so the name of a directory counts only when another one stands in its place. It looks once a short time after each start, because a watcher can miss what happens right then. The log of a service is the exception: it is watched itself, because nobody replaces it and the logs of other programs grow beside it.
5. Every watch of a process is opened by `watching` of `stitchkit/files`. On a Mac all watches share one stream of events, which is made anew when one is opened or closed, and what is written meanwhile is told to nobody. A product measured it: beside a `watchFile` that opened its watches anew after each event, 191 of 200 events arrived, and all 200 without it. So a watch that still holds is kept, and who could have missed something is told to look, once. Bun also gives a new watch to an open one of the same path. When the directory was replaced and one listener still holds the old one, every later listener is deaf with it, so `watching` closes all of them first and opens them again. And Bun leaves out an event that is equal to the one before it and comes within some 3 ms: of a directory that is removed and made again only the end is told, and of two quick writes only the first. So on Bun whoever looks sooner than 10 ms after an event looks once more.
6. The hub has `reconcile()`, for the one who knows that notifications may have been lost. A connection of `changeSubscriptionResource` says it with `disconnected`: it is opened again, and every key is read.
7. A timer to one moment is not a poll. The pause after a failure stays, and for the reloader it now grows. It runs only while the source cannot be read or nothing runs.
8. `WatchedStateStore` is a `StateStore` with `watch`, and the inbox and the outbox require it. A second process may fill the same store, and an outbox that is not told would leave its entry there for good. A store that only one process writes says so with an empty function. A pass that has nothing to do writes nothing, because the store would tell of it and the pass begin again. Between two changes there is one timer at most, to the first moment at which an entry may be taken: after its pause, or after the lease of a process that died.
9. A source that cannot tell may be asked, and the reason stands in the code. The managers of services do not tell when a process has started, and a system does not tell a program that it slept, so `launchd`, `systemd` and `onWake` stay as they are.

## Rejected

- **A long interval kept for safety.** It is woken for nothing and still hides the loss. An hour of a wrong value is not safe either.
- **The old options kept without effect.** A program would believe that it has a net. The compiler finds each of them.
- **A listener on the file alone.** An editor and `writeFileAtomic` replace the file, and the second change would not be heard.

## Consequences

A connection that can die in silence, as a TCP connection does when the machine at the other end is gone, needs a heartbeat of its own that ends in `disconnected`. The interval used to cover that.

A config on a network disk that another machine writes is not told of. Its owner calls `triggerReload`.
