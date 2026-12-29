---
title: "ADR 0414 — A thread of a program is found where it is started"
description: "In a module that starts a Worker, buildBunProgram reads new URL('./file.ts', import.meta.url), puts that file into the program and corrects its address; there is no option for it."
type: decision
status: accepted
created: 2026-12-28
updated: 2026-12-28
---

# ADR 0414 — A thread of a program is found where it is started

**Relations:** Serves **I8**. Amends [ADR 0411](0411-a-part-of-a-program-is-an-import.md).

## Context

ADR 0411 cuts a program at its `import()` and refuses a list of further entries. A thread cannot be started by `import()`, and that record says nothing about it. Bun puts the module of a thread into a program only when it is an entry of the build, so a consuming project with one thread built its program without `buildBunProgram` and repeated what that does.

Being an entry is not enough. Measured with Bun 1.4.5 on Linux x64: in a program `import.meta.url` is the place of the file a module was bundled into, not of the module. A thread started from the folder of the entry was found. The same thread started from a deeper folder worked from the sources and failed in the program with `ModuleNotFound`. In a thread the place is another one again, so a relative address that is right in the program is wrong in its thread.

## Decision

1. The code says what runs as a thread. In a module with `new Worker(…)`, each `new URL('./file.ts', import.meta.url)` that names an existing file with code is a thread, in the call or in a constant above it. `buildBunProgram` reads every file of the program, packages included, and there is no option.
2. The address in the program is corrected to a full one, so the thread is found from any folder and from another thread.
3. A program without threads is built once, as before. One with threads is built again with them, until no new one is found.
4. When a plugin of the program makes the code that starts a thread, the build is refused: the correction would replace what the plugin made.

## Rejected

- **An option that lists the threads.** The code already names the file. A list that is not kept up to date fails only in the finished program, and it does not correct the address.
- **A refusal of every start from a deeper folder.** The code is right, it works from the sources, and the build knows what to write.

## Consequences

A path put together at run time is not found, nor is an address that another module hands over, and such a thread fails in the program as before. A module that starts a thread and names another file with code this way has that file in the program too. A thread that a package starts in this form is part of the program too, and when it does not compile, neither does the program.
