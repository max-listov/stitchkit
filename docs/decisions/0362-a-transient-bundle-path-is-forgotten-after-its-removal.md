---
title: "ADR 0362 — A transient bundle path is forgotten after its removal"
description: "replaceAppBundle unregisters the staged and backup paths once more when their files are gone, because macOS may register a bundle it noticed after the earlier unregister."
type: decision
status: accepted
amends: ["0352"]
created: 2026-12-16
updated: 2026-12-16
---

# ADR 0362 — A transient bundle path is forgotten after its removal

**Relations:** Amends [ADR 0352](0352-macos-bundle-swap-launchservices-and-test-isolation.md) (the LaunchServices order gains a last step). Serves **I9**, **I13**.

## Context

ADR 0352 unregisters a displaced bundle while it is still on disk, removes it, and registers the installed one. `lsd` also registers bundles by itself, on its own schedule. When it does so between the unregister and the removal, the record stays and names a path that no longer exists.

Measured on macOS 27.2.1: 2 of 31 runs left such a record, one for the staged path and one for the backup of a case rename. Both were still there five minutes later. A later series of 60 runs left none, and macOS sometimes drops a dead record by itself, so neither a repeated run nor one LaunchServices dump is a control for this defect.

## Decision

1. **The run's last LaunchServices step unregisters its transient paths after the work directory is removed:** the staged path always, the backup path on a case rename. `lsregister -u` accepts a path that no longer exists, and nothing is left there to register.
2. **The earlier steps stay.** Unregistering before the swap and before the removal keeps LaunchServices from rebinding a record to the moved bundle.
3. **The live test makes the late record itself.** Its adapter registers the transient bundle with the real `lsregister` right after each unregister. The test then reads the LaunchServices dump and also requires that every such path was unregistered again after its removal; the second check fails on every run without step 1.

## Alternatives

- **Unregister only after the removal.** It drops the protection of step 2.
- **Sweep the whole LaunchServices dump after a swap.** A dump takes seconds and lists every application; the run knows its own two paths.
- **Wait for `lsd` to settle.** There is no signal to wait for, and the delay would be a guess.

## Consequences

- A replacement runs one or two more `lsregister -u` calls. A failure of one is ignored, as before.
- An injected `forgetRegistration` is called for paths that no longer exist.
