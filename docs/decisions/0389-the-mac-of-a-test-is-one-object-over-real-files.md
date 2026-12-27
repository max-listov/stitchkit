---
title: "ADR 0389 — The Mac of a test is one object over real files"
description: "A product tests the installation of its service on `createTestMac`, which answers as launchd, `codesign` and Apple's tools, and keeps the files on the disk real."
type: decision
status: accepted
created: 2026-12-25
updated: 2026-12-25
---

# ADR 0389 — The Mac of a test is one object over real files

**Relations:** Serves **I4**, **I8**. Builds on [ADR 0385](0385-the-processes-of-a-service-are-links-beside-its-app.md).

## Context

Every function of `stitchkit/service-host/macos` takes a `runner` and an `adapter`, so a test can stand in for the Mac. What to answer was left to the project. Four consuming projects and this repository had each written a launchd of their own, and three of them a `codesign` too, 75 to 220 lines each.

They were not equal. Two answered every question about a signature with yes, so their tests could not see a program that was replaced after it was signed. One knew no process that ended by itself. Each change of the commands that StitchKit runs broke them one after another, although nothing in the projects had changed.

## Decision

1. `createTestMac` of `stitchkit/testing/macos` is the only one. The tests of this repository use the same object as a product, so it cannot fall behind the commands that StitchKit runs.
2. It is one object. launchd, the table of processes and the signatures know each other: a job that starts is a process with the signature of its file, and one that ends is gone from the table.
3. Files are real. An app, a hard link, a definition and a log stand in a folder of the test, and it reads there what a person would find.
4. A signature covers the contents. A changed file has none, and a changed app is not intact, because that is what the code under test has to notice.
5. It gives the same answers on every system and calls no tool of the machine, also on a Mac. A test that wants a real tool passes that one command on with `answer`.
6. It has no switch for one product. What a project needs differently it says through `answer`, `started` and `sign`.

## Consequences

- A test on it proves the order of the steps and what is left on the disk. That Apple accepts a signature, a launcher or an entitlement is proven on a real Mac only.
- Its answers are part of the public behaviour: a new command of the package comes with its answer here.

## Rejected

- **Recorded answers of a real Mac.** They hold for one version of macOS and one order of commands, and say nothing about a file the test has changed.
- **A fake in `stitchkit/testing`.** Everything that imports it would load the code of the Mac service.
