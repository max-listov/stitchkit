---
title: "ADR 0406 — A program works in the home it is given"
description: "programFolders takes HOME, except the folder of another account, so a program and its service stay in one home."
type: decision
status: accepted
amends: ["0393"]
created: 2026-12-26
updated: 2026-12-26
---

# ADR 0406 — A program works in the home it is given

**Relations:** Serves **I8**. Amends [ADR 0393](0393-a-program-has-one-place-for-its-files-and-its-settings.md), which took the home from the account and never from `HOME`.

## Context

`programFolders` ignored `HOME`, and `createMacosService` and `createSystemdService` follow it. With a changed `HOME` one program stood in two homes: its service was looked for in the new one, its settings were read from the real one.

A consuming project saw what that means for a test. Its tests start the program with a temporary `HOME`, as tests of commands usually do, and the program would have opened the files of the person at that machine. The project gave `root: homedir()` in every call to prevent it.

The reason against `HOME` was `sudo`. On a Mac it keeps the `HOME` of the person, and files written there belong to root afterwards. A service is no reason: launchd and systemd give a service of an account the `HOME` of that account.

## Decision

1. `programFolders` takes `HOME` when it is an absolute path and the folder does not belong to another account. A folder that does not exist yet is taken too.
2. Otherwise the home is the one the system keeps for the account.
3. `XDG_*` is still not read: a terminal may have it, and a service does not.
4. In another home there is no app in `/Applications`, as there is no service: a question says that nothing is installed, and `installMacosApp` is refused with `FOREIGN_HOME`. The folder is the same from every home, so a trial of an installer with a temporary `HOME` found the app that the person works with and would replace it. Under `sudo` the home of the person who called it counts as the right one.

## Consequences

- `sudo notes …` works with the files of root, as before.
- A program that is started with a temporary `HOME` keeps all its files there. `root` is for a test in the same process.
- A person who changes `HOME` in a terminal has other settings there than the installed service. The service itself refuses to be changed from there with `FOREIGN_HOME`.

## Rejected

- **A refusal when `HOME` is not the home of the account.** A container of a CI sets another `HOME` on purpose, and even `--help` would end with an error there.
- **`root: homedir()` as the usual call.** Every program would have to know it, and the one that forgot it would open real files in a test.
