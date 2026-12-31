---
title: "ADR 0434 — A program for a Mac has a small guard of its own"
description: "The native owner-loss guard is built and shipped for a Mac too, buildBunProgram puts it beside a program, and an installation takes it along."
type: decision
status: accepted
amends: ["0385", "0407"]
created: 2026-12-30
updated: 2026-12-30
---

# ADR 0434 — A program for a Mac has a small guard of its own

**Relations:** Amends [ADR 0385](0385-the-processes-of-a-service-are-links-beside-its-app.md), where the guard is one more link to the program, and [ADR 0407](0407-the-native-module-is-signed-before-it-is-packed.md), which names what a Mac has to sign. Serves **I4**, **I8**.

## Context

A command with `ownerLoss: 'terminate'` has a guard above it that ends it when its owner is gone. On Linux the package ships a native guard of 50 KB. On a Mac there was none, and a program compiled by Bun started itself once more for every command. A consuming project measured 18 to 180 MB for each such process, with eight services on one machine.

The source had the code for a Mac already, and one project compiled and signed it by itself.

## Decision

1. The package ships the guard for a Mac with Apple silicon and with Intel. `zig cc` builds all four from one source on any machine, for macOS 13 and later.
2. `buildBunProgram({ guard: true })` puts the guard beside the program as `<outputPath>-guard`, also when it builds for another system. For a Mac it is signed like the addons of the program: the identity of the program, `<identifier>.guard`, the hardened runtime and no entitlements. A signed one is kept and taken again, so the same code stays the same files.
3. It is not the default. A program is one file today, and whoever copies that file alone would release half of it without a word.
4. `installProgram` and `installMacosProgram` take the guard beside the source along, before the program, and remove one that the source has no more. `installMacosProgram` asks for the same developer first. A file with that name that is no guard is neither used nor touched. The way back of an installation covers the guard.
5. With `processes`, `<product>-guard` is a link to that file and no longer to the program.
6. A core release is refused while a guard for a Mac has no Developer ID and no timestamp. Apple looks into archives, so an unsigned one inside a package makes it refuse the image of a product. An archive for trying out is packed without that check.

## Consequences

- A new guard needs a Mac with the identity before a release, like the native module: `sign:native-contained-files` signs both.
- A program that runs from its package on a Mac gets the native guard without a change.
- A program built without `guard: true` works as before, with itself as the guard.

## Rejected

- **The guard inside the program, written out at the first command.** A signed file would have to be laid out and checked at run time in a folder that every program of the person can write to.
- **Compiling at the product.** Each would need a compiler and would have its own version of the code that kills processes.
