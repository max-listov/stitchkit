---
title: "ADR 0411 — A part of a program is an import"
description: "buildBunProgram makes parts of what import() loads, behind splitting, and has no list of further entries."
type: decision
status: accepted
created: 2026-12-26
updated: 2026-12-26
---

# ADR 0411 — A part of a program is an import

**Relations:** Serves **I8**.

## Context

Bun reads all of the code of a compiled program before its first line runs. A consuming project has a large command line and four small commands that are called all the time. It built each small command by itself, put it beside the large one and started it by a name put together at run time. It asked for the same inside one file: further entries for `buildBunProgram`, each under a name.

Bun can also cut a program at its `import()`. Both ways were built from the code of that project on Linux x64 with Bun 1.4.5 and run twelve times in turn. The numbers are medians. `splitting` and the separate entries have bytecode, the first column has not.

| Command | One piece | Separate entries | `splitting` |
|---|---|---|---|
| `--version` | 331 ms, 90 MB | 58 ms, 61 MB | 27 ms, 40 MB |
| A status line | 359 ms, 92 MB | 44 ms, 42 MB | 39 ms, 42 MB |
| A read for another machine | 370 ms, 102 MB | 69 ms, 63 MB | 69 ms, 55 MB |
| A call to the service | 534 ms, 129 MB | 90 ms, 66 MB | 90 ms, 63 MB |
| Size of the file | 129 MB | 178 MB | 151 MB |

`--version` gains most, because the large command line loads its own rare commands with `import()` too.

## Decision

1. `splitting` makes a part of what an `import()` loads. There is no list of entries: the code says where it is cut, the type checker follows it, and a shared module stands in the program once. (amended by ADR 0414: a thread becomes an entry, found in the code that starts it; there is still no list)
2. It is off by default. Bun runs a shared part before the part that imports it, so a module can run before the one that is written above it. A program that relies on the order would change without a word.
3. `bytecode` is a setting of its own, off by default, because the file grows. The format is always ESM: bytecode alone would mean CommonJS, which has no `await` at the top.
4. The plugins of StitchKit go before those of the program, so no plugin takes an addon that has to be signed.

## Rejected

- **Further entries with names.** The name is a string that no check follows, a shared module stands in the program once for each entry (amended by ADR 0414: only without `splitting`), and it was no faster in any command.
- **`splitting` for every program.** See point 2.
- **`bytecode` that switches `splitting` on.** The first is safe for every program and the second is not.
