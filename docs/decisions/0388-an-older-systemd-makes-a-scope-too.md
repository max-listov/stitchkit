---
title: "ADR 0388 — An older systemd makes a scope too"
description: "A transient scope needs systemd 236; the option against expansion is given only to a version that expands."
type: decision
status: accepted
amends: ["0332"]
created: 2026-12-25
updated: 2026-12-25
---

# ADR 0388 — An older systemd makes a scope too

**Relations:** Serves **I9**. Amends [ADR 0332](0332-work-runs-in-its-own-boundary-and-names-its-owner.md).

## Context

ADR 0332 refused a systemd older than 254, because `--expand-environment=no` came with that version and a scope without it was seen to rewrite `${HOME}` and `$$` in the arguments. That was observed on version 259. The release notes of systemd say that expansion was off by default for `--scope` until version 258, and before version 254 `systemd-run` did not expand at all.

The refusal had a price. Debian 12 has version 252 and Ubuntu 22.04 has 249, and a service there could not start its own updater outside itself.

## Decision

1. A transient scope needs systemd 236, the first whose `systemd-run` takes `--collect`. An older one is `systemd-too-old`, as before.
2. `--expand-environment=no` is given from version 254 on, where it exists. An older version passes the arguments as written without it.

## Consequences

- The version is asked before every launch, as before; it now also decides the arguments.
- Checked on systemd 252 and 259 with the same tests: arguments with `${HOME}` and `$$` arrive as written, and the scope holds a descendant that called `setsid`.
