---
title: "ADR 0394 — A stopped command ends with its whole session"
description: "A deadline, a cancellation or the loss of the owner ends every process of the command's session, also one with a process group of its own; a daemon that called setsid is left alone."
type: decision
status: accepted
created: 2026-12-25
updated: 2026-12-25
---

# ADR 0394 — A stopped command ends with its whole session

**Relations:** Serves **I8**, **I9**, **I10**. Extends [ADR 0243](0243-a-command-stops-by-one-named-policy.md) and amends [ADR 0246](0246-a-command-stops-its-descendants-by-default.md).

## Context

A command was stopped by a signal to its process group. A compiler driver gives each compiler it starts a group of its own, and so does a shell with job control. A Swift build that ran out of its time ended with `COMMAND_LIMIT`, and one compiler of it went on for 18 minutes at half a core, with nobody left to stop it.

The group is what one signal reaches. It is not what the command started.

## Decision

**The boundary of a stop is the session of the command.** Every command with `group: 'own'` already leads a session. A process leaves it in one way, with `setsid`, and that is how a daemon says it is to outlive the command. A group of its own says nothing of the kind.

- **When:** a deadline, an abort of `signal` or `killOn`, any failure that stops the command, and the loss of the owner under `ownerLoss: 'terminate'`. The [stop policy](../guide/native-io.md#stopping-a-command-the-stop-policy) is the same: with `target: 'group'` the first signal goes to all of them, with `target: 'leader'` to the leader alone, and KILL ends whoever is left.
- **Nobody starts another process meanwhile.** Before KILL the members are frozen with `SIGSTOP` and listed again, until a list shows nobody new. The guard of `ownerLoss` is not frozen: it has to act if the owner dies at that moment.
- **Only this command.** A process is known by its number and its start time. When the number of a finished leader belongs to somebody else, nothing is looked for by it.
- **A failure is told.** If the processes cannot be listed, the group is killed all the same, and the command ends with `COMMAND_CLEANUP`.

**The list comes from the kernel, not from `ps`.** Linux has it in `/proc`; on macOS the addon of StitchKit reads it with `sysctl` and asks `getsid` for each session. A stop needs the list several times within `cleanupTimeoutMs`, two seconds by default. On a Mac with a load of 67 to 79 one `ps` took 150 to 170 ms and up to 964 ms; the kernel answered in 3 to 4 ms and at worst in 240 ms.

A bundle without the addon still uses `ps`, which does not tell the session. There the members are the descendants, down to a process that leads a session of its own.

**A process that never finishes exiting is not called gone.** macOS can keep one for hours, and no signal ends it. The list calls it `E`. The stop waits for it until `cleanupTimeoutMs`, then ends with `COMMAND_CLEANUP` and names the process, or the group of the command, and the state. To wait longer would hang the caller, and silence would hide what still holds its files and ports.

**`EPERM` from a group on macOS does not mean somebody else's live process.** `killpg` answers it when it finds nobody to signal: all who are left are zombies or still exiting. `kill` answers with success for both of them, and `ESRCH` is only for what is gone. So `EPERM` proves neither life nor death. The stop goes on to the other groups of the command and asks the list who is left.

**After a leader that ended by itself nothing changes.** `descendants` still speaks of the group it left.

## Consequences

- One member that was exiting before the stop began, in a group of its own and with its parent gone, cannot be connected to the command on macOS: the kernel no longer tells its session.
- Without the addon one member can be missed on macOS: it has a group of its own, and its parent had ended before the stop began. Nothing in the list of `ps` connects it to the command any more.
- `detached: true` of Node and Bun calls `setsid`, so a helper started that way still outlives the command.

## Rejected

- **To follow parents only.** An orphan would be missed on Linux too.
- **To end processes that called `setsid`.** A command that starts a daemon on purpose would lose it with every stop.
- **A mark in the environment.** macOS does not show the environment of protected programs, and a program may clear it.

## Verification

`packages/core/tests/native-command-tree.test.ts` starts a member in a group of its own and proves that a signal to the group of the command would not reach it. It is gone after a deadline, after a cancellation with either `target`, with and without a guard, and after `SIGKILL` of the owner. The same program in another session goes on. With the change taken out, these seven tests fail.

The first version used `ps` on macOS. In one of 31 runs on a busy Mac the command ended with another code than `COMMAND_LIMIT`; by the code only `COMMAND_CLEANUP` was possible. With the list of the kernel eight runs of eight ended with `COMMAND_LIMIT`, a real `swiftc` that ran out of its time among them, and no compiler was left.
