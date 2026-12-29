---
title: "ADR 0426 — The settings may live in a file that holds more"
description: "defineSettings takes the name of a JSON file the program already has, and gives its other writers one call that shares the lock."
type: decision
status: accepted
created: 2026-12-29
updated: 2026-12-29
---

# ADR 0426 — The settings may live in a file that holds more

**Relations:** Serves **I8**. Builds on [ADR 0393](0393-a-program-has-one-place-for-its-files-and-its-settings.md).

## Context

A consuming project kept its settings in a JSON file of its own, beside the name of the machine and a list of others. `defineSettings` wrote only `settings.json`, so the program had two files. The command showed a default while the program worked with the value of the older file. A window wrote to one file and the command to the other, and the choice made in the window had no effect.

The older file could not be given up: the version before reads it after a rollback.

## Decision

1. `file` names the file inside the `config` folder. The default stays `settings.json`. A path is refused.
2. `changeOthers` changes the members that are not settings, under the lock of `change`. It gets them and answers with all that shall stay.
3. A setting in that answer is refused. Only `change` checks a value, keeps the journal and asks the running program.
4. A write never opens a file that was closed to somebody. The library does not know what the other members are.

## Consequences

- Every writer of such a file has to go through `defineSettings`. One that writes the file itself can put back an old value.
- A settings file of a machine that was made with mode `0600` keeps it. Before, the first change opened it to everybody.

## Rejected

- **Publishing the path of the lock.** Each writer would then repeat the reading, the order, the mode and the atomic write, and one that forgets the lock looks the same as one that does not.
- **Reading both files, the older one second.** Two places for one value are the defect.
