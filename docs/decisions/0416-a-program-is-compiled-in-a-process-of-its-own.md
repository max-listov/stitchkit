---
title: "ADR 0416 — A program is compiled in a process of its own"
description: "buildBunProgram runs Bun.build in a child process, so the caller keeps its directory and a signal or a limit ends the build at once; plugins stay in the caller and are asked over the channel."
type: decision
status: accepted
created: 2026-12-28
updated: 2026-12-28
---

# ADR 0416 — A program is compiled in a process of its own

**Relations:** Serves **I8**.

## Context

`Bun.build({ compile })` writes an unfinished program of about 100 MB into the directory its process runs in, takes no signal and cannot be stopped. `buildBunProgram` gave each build a directory by moving the whole process there. Meanwhile every relative path in the caller led elsewhere, builds had to stand in a queue, and one that hung held the rest. A consuming project that needed a limit kept its own call of `bun build --compile`.

## Decision

1. **The compiler runs in a child process with a directory of its own.** The caller never leaves its directory, and builds run side by side.
2. **Stopping is killing that process.** `signal` answers `CANCELLED` and `timeoutMs` answers `TIMEOUT`. Both answer after the process has ended and its files are gone. There is no limit by default: the first build for another system loads the runtime of that system, and nobody knows how fast.
3. **Plugins stay in the caller.** They are functions over the caller's state, such as a signing identity or a cache. The caller collects what they register, and the child asks for each file over the channel between them.
4. **What cannot be asked over a channel is refused by name.** `onBeforeParse` is native code inside the compiler. A builder without it would skip such a plugin silently.
5. **The child is started from the text of one function.** A project that bundles StitchKit carries no extra file, and a compiled program that builds others needs no path to one.
6. **The child ends with its caller.** It exits when the channel closes, so a caller that was killed leaves no compiler behind.

## Consequences

- A crash of the compiler is a refusal with its signal, no longer the end of the caller.
- Several builds at once take the memory of several. A caller that wants them in turn awaits each.
- The function that is started from its text can name nothing of its module. Only a test that runs it shows a mistake there.

## Alternatives

- **A worker thread.** It has the directory of its process, and stopping it does not stop the compiler.
- **`bun build --compile` as a command.** It takes no plugin.
- **Plugins as paths of modules that the child loads.** Every caller would have to move its plugins into files, and those that share state with the caller could not be written.
