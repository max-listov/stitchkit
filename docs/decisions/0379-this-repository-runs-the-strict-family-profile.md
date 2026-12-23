---
title: "ADR 0379 — This repository runs the strict family profile"
description: "Format and lint rules come from StitchDevKit; two rules for applications are deferred by name, casts and late imports carry their reason in place, and 31 size exceptions record the change of line width."
type: decision
status: accepted
created: 2026-12-23
updated: 2026-12-23
---

# ADR 0379 — This repository runs the strict family profile

**Relations:** Serves **P**. Amends [ADR 0199](0199-one-owner-per-name-and-one-way-per-job.md) in the count of its size exceptions. Builds on [ADR 0003](0003-two-context-types.md).

## Context

`biome.json` took the shared formatter of StitchDevKit and none of its rules, and nothing said so: a check without a declared profile was green. The rules stand for mistakes the applications of the family have made. The framework they are built on was the one tree nobody had read with them.

Connecting them named about 2000 places. Half were two rules written for applications that *use* StitchKit. The rest was ours: 774 type assertions, almost all in tests, and 187 late imports. Reading them found one defect in shipped code, a release directory whose mode followed the umask of whoever installed it, and two tests that asserted a list where the provider sends a string.

## Decision

1. `.passport.json` declares the profile `strict` and the boundaries of this repository. It is read by the tools that check the source, never by a build, a test or a start ([ADR 0104](0104-the-project-declaration-ships-from-the-framework.md)).
2. `no-inline-contract-schema` and `stitchkit-consumer-contract` are deferred there, with the reason. They tell an application to use what this repository defines.
3. A cast in `src/` stands at a boundary of ADR 0003 and carries `biome-ignore lint/plugin/no-type-assertions: <reason>`. A new one without it does not pass `lint`.
4. A test does not cast. An answer is read through a schema (`shaped`) and an error by its class (`instanceOf`), both in `tests/support/narrow.ts`. A value the type refuses is handed over under `@ts-expect-error`, so the test also proves that the type refuses it.
5. The line width is the family's 90, not 95.
6. Lines are the unit of the size limits, and a narrower line makes more of them. The limits stay 200 and 500. What crossed them by this change alone is listed as an exception with that reason, 31 in `src/` and 4 in the scripts, and the ceilings of 8 older ones were measured again. The list shrinks from here as before.

## Consequences

- The files of the family are formatted alike, and a rule StitchDevKit adds reaches this repository with its next update.
- A rule that is wrong here is reported to StitchDevKit, not worked around.
