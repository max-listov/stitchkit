---
title: "ADR 0407 — The native module is signed before it is packed"
description: "The Darwin modules are signed with a Developer ID on a Mac and kept in the repository, and a package without that signature is refused."
type: decision
status: accepted
amendedBy: ["0434"]
created: 2026-12-26
updated: 2026-12-30
---

# ADR 0407 — The native module is signed before it is packed

**Relations:** Serves **P**. Builds on [ADR 0136](0136-one-exact-tree-drives-a-package-aware-release-train.md), which has a release prove the files that it ships.

## Context

The package carries one native module for each kind of Mac. CI compiled both, and no one signed them: the arm64 file had only what the linker writes, the x64 file had nothing.

A program that uses the package ships the module inside its own release archive. Apple looks into archives when it notarizes. A consuming project put such an archive into a disk image, and Apple refused the whole image for these two files. The project could not repair that: its release archive is already closed by a signature of its own.

## Decision

1. Both modules are signed with a Developer ID and a secure timestamp on a Mac that has the identity, by `bun --filter stitchkit sign:native-contained-files`. They are kept in `packages/core/native/`, because they change rarely. (amended by [ADR 0434](0434-a-program-for-a-mac-has-a-small-guard-of-its-own.md): the owner-loss guards for a Mac are signed by the same command and stay in `native-guard/bin/`.)
2. `native/signed.json` beside them names the source they were built from. It is not in the package.
3. A pack is refused when a module has no such signature, is not the file of the record, or was built from another source. The signature is read from the bytes of the file, so the check runs on Linux.
4. Every CI proof and the release use these files. CI compiles the source too, but only to prove that it compiles, and `codesign` there proves that the signature holds.

## Consequences

- A change in `native-src/` or in its build script needs a Mac with the identity before the package can be packed.
- What was tested is what ships: no job makes a module of its own any more.
- Getting the modules from the last published package is gone. The repository has them.

## Rejected

- **The key in CI.** It could sign anything in the name of the owner, for a file that changes a few times a year.
- **Signing in the project that ships the module.** Each one would need the key at the moment it builds its archives, which happens on Linux.
- **Trust in the record alone.** A file with the right sum can still have no signature.
