---
title: "ADR 0413 — Product pause records before stopping and shares the owner-stopped rule"
description: "createProductPause writes a 0600 record atomically under an exclusive lock before stopping parts, reads one status.stopped rule across Linux and macOS services, and deletes the record only after resume succeeds."
type: decision
status: accepted
created: 2026-12-26
updated: 2026-12-26
---

# ADR 0413 — Product pause records before stopping and shares the owner-stopped rule

**Relations:** Serves **I8**, **I9**, **I10**. Builds on [ADR 0397](0397-the-owner-of-a-machine-has-a-say-beside-the-unit.md).

## Context

When a release installer backs up or restores a product's data directory before launching a new
build (or rolling back a failed build), every part that writes to that data — the background
service and, on macOS, the desktop app — must stop cleanly and come back afterwards in the exact
state the owner left it in.

Ad-hoc stop/start scripts in installers break on four failure modes:

1. Stopping first and recording afterwards loses the list of running parts if the process is
   killed mid-pause, leaving the product down after rollback.
2. Re-implementing "was this service stopped by the owner?" outside the service layer diverges
   from `install({ keepStopped: true })` and treats crashing or half-installed (`unfinished`)
   services as intentionally stopped.
3. Calling `pause` twice when parts are already stopped overwrites the record with an empty list.
4. Silently ignoring a corrupt record or an unknown part name lets `resume` report success while
   leaving a component stopped.

## Decision

1. **`status().stopped` is the one owner-stopped rule across both services.** Both
   `SystemdServiceStatus` and `MacosServiceStatus` expose `stopped: boolean` computed by the same
   rule `install({ keepStopped: true })` reads: installed, stopped/unloaded by the owner, and not
   interrupted mid-change (`!unfinished`). A crashing service waiting to restart is `stopped: false`.
2. **`createProductPause` (`stitchkit/service-host`) writes before it stops.** Under
   `withExclusiveLock`, `pause()` probes every configured `ProductPausePart`, merges active part
   names with any existing record (never removing prior entries), writes the `0600` JSON record
   atomically via `writeFileAtomic` BEFORE calling any `part.stop()`, and then stops the active
   parts.
3. **`resume()` starts from what stands now and removes the record last.** If no record exists,
   `resume()` returns `{ resumed: false, started: [] }` without touching any part. Otherwise it
   starts every recorded part using its standing definition/build and waits for readiness; only
   after every part starts cleanly does it remove the record file. Any start failure throws
   `ProductPauseError('START_FAILED')` with the part name and cause and leaves the record on disk
   so `resume()` can be retried.
4. **Corrupt records and unknown parts fail loudly.** Invalid JSON or schema mismatch throws
   `ProductPauseError('CORRUPT_RECORD')` naming the file path; a part name absent from
   `options.parts` throws `ProductPauseError('UNKNOWN_PART')` naming the unknown part(s).
5. **One adapter per part kind, zero duplicate stop/start machinery.** `servicePart(service)`
   (`stitchkit/service-host`) works for both `createSystemdService` and `createMacosService` via
   `status().stopped`, `stop()`, and `restart()`. `macosAppPart(place)`
   (`stitchkit/service-host/macos`) inspects with `inspectMacosApp`, quits via the shared `quit`
   path used by `installMacosApp`, and restarts without raising a window via `startMacosAppQuietly`.

## Consequences

- Crash recovery across backup/restore updates is deterministic: killing the process after writing
  the record or between stopping two parts still lets `resume()` restore every recorded part.
- Services stopped by the owner stay stopped across pause/resume and `install({ keepStopped: true })`
  under one single rule.
- Both `SystemdServiceStatus` and `MacosServiceStatus` carry `stopped: boolean` as a non-breaking
  additive field.
