---
title: "ADR 0369 — The declaration states secrecy and any number in version 2"
description: "Project declaration version 2 gives every env variable a required secret flag and adds the number shape; declareEnvVariables fills both from the environment definition; version 1 is read for one release because a deployment reads it in two versions."
type: decision
status: accepted
created: 2026-12-17
updated: 2026-12-20
---

# ADR 0369 — The declaration states secrecy and any number in version 2

**Relations:** Serves **I3** (secrecy comes from the one environment definition, never restated),
**I8** (one rule for which variable is secret, instead of a reader's guess by name), **I11** (the
declaration stays an optional leaf) and **I14** (a break that is marked and migrated). Amends
[ADR 0363](0363-the-environment-is-declared-once-and-loaded-without-writing-process-env.md) item 8.

## Context

`env.variables` of declaration version 1 says a variable's name, shape, whether a deployment must
supply it and its enum members. Two things a deployment needs were missing:

- **Whether a value is secret.** A deployment that writes release logs, reports or refusals has to
  mask secret values. Version 1 does not say which they are, so the reader guesses from the name — the
  same guess `stitchkit/env` makes, minus what only the definition knows: a variable marked with
  `secret()` under an ordinary name, and a secret-sounding name the browser holds, which is never
  secret. Two guesses at one fact disagree without a signal.
- **A number that is not whole.** `declareEnvVariables` refused `z.coerce.number()` without `.int()`,
  because version 1 had no shape for it. An application with a ratio or a rate could not declare
  itself.

The declaration refuses unknown keys, and its own rule says every added field is a version bump: a new
field is a breaking change for every project that writes a declaration, the starter's included.

## Decision

1. **`PROJECT_DECLARATION_SCHEMA_VERSION` is 2.** Every entry of `env.variables` carries
   `secret: boolean`, required: an absent answer would read as "not secret", which is the one wrong
   answer that leaks. `ProjectEnvShapeSchema` gains `number` — any finite number; `integer` stays the
   whole number, and a listener's port variable must still be `integer`.
2. **`declareEnvVariables` takes the environment definition**, not its `shape`:
   `declareEnvVariables(applicationEnv)`. It reads the definition by structure — `shape` and
   `secretNames()` — so `stitchkit/declaration` still imports no other framework part and
   `stitchkit/env` does not import it. `secret` is `true` exactly for the names `secretNames()` lists;
   the shapes are read from the schemas as before, with `number` for a number without `.int()`. Taking
   the definition rather than a list of names beside the shape means a caller cannot forget the
   secrets and declare every variable public.
3. **Version 1 is read for one release, and comes back as itself.** `parseProjectDeclaration` returns
   `ProjectDeclaration` (version 2) or, for version 1, `ProjectDeclarationVersion1` with
   `schemaVersion: 1` and variables without `secret`. It does not upgrade a version 1 declaration with
   `secret: false`: what version 1 never said is unknown, and a reader decides what unknown means
   (masking by name, as it did) by checking `schemaVersion`. The same cross-field rules hold for both
   versions. Writers — `declareEnvVariables`, the scaffolder, a project's own generator — write
   version 2 only.
4. **Why a window here, and nowhere else in this break.** A clean break with no transition is the rule
   for this repository. The one exception is data that a running reader reads in two versions, and a
   declaration is such data: a deployment reads `project.json` of every project it serves, at the
   commit of the release it brings up or brings back. A reader built on a version-2-only parser would
   refuse every project that has not migrated yet and every rollback to a release written before it
   did. The window covers the declaration document only; the `declareEnvVariables` signature, the
   types and the schemas break at once.
5. **The window closes in the next breaking minor after the release wave** has migrated the projects
   this repository's owner controls: the version 1 schema and `ProjectDeclarationVersion1` are
   removed, and `parseProjectDeclaration` returns `ProjectDeclaration` again. Closing it earlier is the
   refusal described in item 4. *(Window closed 2026-12-20 after migrating controlled projects and active
   deployments to version 2: `ProjectEnvVariableVersion1Schema`, `ProjectDeclarationVersion1Schema`, and
   `ProjectDeclarationVersion1` are removed; `parseProjectDeclaration` refuses version 1 naming its
   version before reading any field and returns `ProjectDeclaration`.)*
6. **The starter moves in its own train.** Its template builds against the published release its
   catalog names, so it keeps declaration version 1 and `declareEnvVariables(applicationEnv.shape)`
   until this release is published; the starter-HEAD review records the deferral
   ([ADR 0099](0099-starter-head-skips-require-versioned-review.md)). Until then the scaffolder in this
   tree reads the template's version 1 through the window, and the example declarations are written in
   the version the template declares.

## Consequences

- A deployment masks the values the application itself treats as secret, and checks a fractional value
  against `number` instead of the project being unable to declare it.
- Every project that writes a declaration migrates: hand-written declarations add `secret` to each
  variable and set `schemaVersion: 2`; generated ones pass the definition to `declareEnvVariables` and
  regenerate ([upgrading](../guide/upgrading.md)).
- A reader on this release branches on `schemaVersion` for one release; after the window closes, a
  version 1 declaration is refused with its version named, like any other unknown version.

## Rejected

- **Upgrade version 1 in place with `secret: false`.** One type for every reader, and a declaration
  that says "not secret" about a password nobody classified.
- **`declareEnvVariables(shape, { secretNames })`.** An optional list is forgotten silently; a required
  one is the definition taken apart by the caller.
- **Secrecy from the schemas alone.** A schema cannot tell that the browser holds its variable, which
  makes it public whatever it is called.
- **A version 2 reader only, with readers migrating first.** A deployment cannot migrate the projects
  it serves; it would refuse them instead.
