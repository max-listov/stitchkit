---
title: "ADR 0397 — The owner of a machine has a say beside the unit"
description: "A service accepts what the owner set in the drop-ins of its unit, leaves the earlier unit in its place also when it does not run yet, and can update a stopped service without starting it."
type: decision
status: accepted
created: 2026-12-25
updated: 2026-12-25
---

# ADR 0397 — The owner of a machine has a say beside the unit

**Relations:** Serves **I8**, **I9**. Amends [ADR 0309](0309-service-host-supervision-primitives.md). Extends [ADR 0385](0385-the-processes-of-a-service-are-links-beside-its-app.md).

## Context

`createSystemdService` was built on the calls that own a unit completely: any drop-in is foreign, and an apply that fails puts back the bytes that were there before it. A consuming project tried it on servers it already had, and three things did not hold.

- Its owner limits memory and sets a slice in `<unit>.d/*.conf`. That is how systemd is meant to be adjusted without a change of the unit, and the installation refused each such machine.
- The earlier service started a file that the installer of the new one had replaced. The new build did not answer, so the earlier unit was put back. It did not stay for two seconds either, and the same rollback put the new unit in its place, whose program was already removed. The file came back a moment later, and nothing was left to start it.
- An update of a service that its owner had stopped started it.

## Decision

1. **A service accepts a drop-in, unless it sets `ExecStart=`.** That one starts another program, so the service is no longer the one that was installed; it is refused with `FOREIGN_DROP_IN`. `checkSystemdUnit`, `installAndStartSystemdUnit` and `reloadSystemdUnit` have `acceptDropIns` for the same, and refuse every drop-in without it.
2. **On the way back the earlier unit is the one that stays.** It is written, enabled and started. When it does not run, nothing replaces it, and systemd goes on starting it as it says. The error has `rolledBack: true` with the reason in `rollbackError`: the unit is back, and what it starts is not there yet.
3. **`install({ keepStopped: true })` updates a stopped service and leaves it stopped**, on Linux and on a Mac. Nobody asks it whether it is ready. A service that runs is updated as always, and so is one whose last installation was cut off, because it was not its owner who stopped that one.

## Rejected

- **A list of the directives a drop-in may set.** The limits and the environment are the owner's, and systemd adds directives with every version. Only the program is what the installation answers for.
- **`rolledBack: false` for an earlier unit that does not run yet.** It says that the new one is still there, and sends the reader to the wrong unit.
- **Never to start a stopped service.** `install` is also how a service is started the first time and repaired, so the caller says what it wants.
