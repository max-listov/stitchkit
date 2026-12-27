---
title: "ADR 0398 — One Ctrl-C is one signal"
description: "A signal that comes within 100 ms of the first one is a copy of it and not a second press, so a program started with `bun run` stops cleanly on Ctrl-C."
type: decision
status: accepted
amends: ["0076", "0084"]
created: 2026-12-26
updated: 2026-12-26
---

# ADR 0398 — One Ctrl-C is one signal

**Relations:** Serves **I10**. Amends [ADR 0076](0076-explicit-process-signal-binding.md) and [ADR 0084](0084-stdio-signals-are-close-only.md).

## Context

`bindProcessSignals` drains on the first signal and forces on the second. It counted as one only the signals of one turn of the event loop.

A terminal sends Ctrl-C to every process of the foreground group. A program started with `bun run` or `npm run` gets that signal, and the launcher, which got it too, passes it on. So one press arrives twice, and three times under two launchers. Measured on Bun 1.4.5 over eight runs: a copy came in five of them, between 0.02 and 1.85 ms after the first, always in a later turn. Every such stop was a forced one. The program cut its requests, closed nothing in order and ended with a failure, and the person had pressed once.

It is the same shape as a launcher between a supervisor and a role, which a consuming project met before: the stop signal arrived twice and a 15 s drain ended in 1.3 ms. The answer then was to start the role without the launcher. That is right for a supervisor, but nobody types the program path instead of `bun run start`.

## Decision

A signal that comes within 100 ms of the first is a copy of it, whatever its name. `bindProcessSignals` and `bindStdioProcessSignals` ignore it. Later signals force and escalate as before.

100 ms is fifty times the longest delay measured and shorter than a person needs to press again. It is not an option: no application knows better how fast a launcher is.

## Alternatives

- **Count the presses of a person and ask for a third.** The number of copies depends on the number of launchers.
- **Recognise the sender.** `si_pid` tells the terminal from a launcher, and neither Bun nor Node shows it to a handler.
- **Tell people to start programs without `bun run`.** The first thing a new project prints is `bun run dev`.
