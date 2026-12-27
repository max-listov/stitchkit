---
title: "ADR 0390 — A product decides when it updates, and StitchKit remembers"
description: "The turn that looks for a newer release, waits and installs it is one function; the moment, the source and the installation are the product's."
type: decision
status: accepted
created: 2026-12-25
updated: 2026-12-25
---

# ADR 0390 — A product decides when it updates, and StitchKit remembers

**Relations:** Serves **I4**, **I8**. Builds on [ADR 0373](0373-an-installer-knows-the-release-contract-and-no-product.md).

## Context

Two consuming projects had a service that installs its own releases, each with a loop, a record and rules of its own. One waited until no agent had called for a minute, the other until its machine had known the release for a while, so that a fleet can watch it on one machine first. One remembered a version that did not install, the other downloaded it again at every turn. One forgot after each restart how long a release had waited.

What they shared was not the rule but everything around it: when to look, what to keep when the look fails, what to write before the installation ends the process, and when to try again.

## Decision

1. `createProductUpdates` is one turn and no schedule. A service has `createManagedSchedule` already, with its own rules for stopping and for errors.
2. The product says when nobody is disturbed, with `mayInstall`. It gets how long this installation has known the release. There is no option for quiet, patience or settling: they are one line each in the product.
3. The product reads the newest version and installs it. `createProductInstaller` does both for a product that releases by the contract; the turn does not require it.
4. The attempt is written before the installation starts, because a successful one ends the process and a failed one may too. A version is tried again after `retryMs`; another version is not held back.
5. The record is a file with a public schema. The command line beside the service and a settings page read the same one. A look that failed changes `problem` and `checkedAt` and keeps the rest, so what is known is not mistaken for what was asked.
6. `installed` may answer that nothing is there. A running service does not notice that its file is gone, and it could not start again.

## Consequences

- A damaged record is an empty one: the installation looks again and may try a failed version once more.
- When the installation runs outside the service, the program that does it writes why it failed. The turn cannot know.

## Rejected

- **A setting for automatic updates.** Where a product keeps its settings is its own; switched off, it does not call `run`.
- **The loop inside `createProductInstaller`.** The installer works for an application that manages other products, on any machine; this is a program that looks after itself.
