---
title: "ADR 0430 — A window learns a setting from its declaration"
description: "A setting says its title, its place and whether a change gives more rights; the kind of its value is read from the schema and told as one flat list."
type: decision
status: accepted
amends: ["0393"]
created: 2026-12-29
updated: 2026-12-29
---

# ADR 0430 — A window learns a setting from its declaration

**Relations:** Amends [ADR 0393](0393-a-program-has-one-place-for-its-files-and-its-settings.md), decision 3. Serves **I3**, **I8**, **I9**.

## Context

`defineSettings` describes a setting once for the program and its command. A consuming project draws its settings in windows on a Mac and a phone, and the declaration did not say enough for that: no short name, no place, no field to draw, and nothing about a change that gives a program more rights. So the project kept a second list, and a setting that was missing there was simply not in the window.

## Decision

1. `title` and `place` (`page`, `section`) are optional words of a setting, and `list` repeats them. The names of pages belong to the program. One that wants every setting to have a place demands it with a type of its own.
2. `list` says the `kind` of a value: a switch, a choice, a number with its bounds, a text, a list, entries, an object, one of several kinds. It is read from the schema through the one conversion to JSON Schema, as the value is given and not as it is read. Nothing repeats it by hand.
3. A schema that has no such kind is `unknown`. A text field for it would let a person write what the schema then refuses.
4. What a value holds is told in `parts`, one flat list where each part names its holder by position. The client may be written in a language without recursive types, and the generated Swift client is.
5. `opens(before, after)` says whether a change gives more rights. `plan`, `change` and the journal carry the answer, also for a secret, whose value they do not show. All changes of one setting are compared by what they lead to.
6. When the value before cannot be read, the change counts as one that gives more rights.
7. `change` with `mayOpen: false` refuses such a change with `OPENS_MORE`, under the lock. A caller that asks `plan` first and changes later could be overtaken by another writer in between.

## Consequences

- A program without these words works as before; its `list` gains `kind` and, where a value holds others, `parts`.
- The library does not ask the person. Which window, Touch ID or a signature from a phone is right belongs to the program.
- The kind of a value behind a transform is the kind before it: `z.stringbool()` is a text.

## Rejected

- **A nested kind.** It reads better in TypeScript, and the Swift generator refuses a type that holds itself.
- **The JSON Schema itself.** Every window would have to know how Zod writes a nullable enum or a whole number.
- **A type of the place given to `defineSettings`.** TypeScript does not infer it from the settings beside their schemas, so every program would have to write both types out.
