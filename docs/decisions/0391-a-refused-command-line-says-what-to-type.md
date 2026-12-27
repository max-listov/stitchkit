---
title: "ADR 0391 — A refused command line says what to type"
description: "An unknown option or command names the nearest declared one or what the command requires, --json answers it as a record, and no value of the line is repeated."
type: decision
status: accepted
created: 2026-12-25
updated: 2026-12-25
---

# ADR 0391 — A refused command line says what to type

**Relations:** Serves **I2**, **I13**. Builds on [ADR 0325](0325-a-local-cli-exit-code-says-whether-the-request-left.md).

## Context

The callers of a CLI are agents more often than people. In a consuming project one of them wrote `--chat` for `--channel` in eleven calls in a row. Each was refused with `Unknown option "--chat"` and nothing else, so the caller had no way to tell a wrong name from a missing feature.

With `--json` that refusal was still a sentence, while every other failure was a record. And an unknown short option was repeated whole, `-t=<token>` with the token.

## Decision

1. An unknown option or command names the nearest declared name when one is really alike: one name begins the other, or there is at most one typo in every three letters. Case, `-` and `_` do not count.
2. When none is alike, an option refusal lists the options the command requires. Both end with the help command to run.
3. The names are those `--help` shows, read from the presentation schema. A command discovered from a server gets the same answer as one an author wrote. The options of the command come before those that every command has.
4. With `--json` every refusal of a line is one record on stderr, like any other failure. The hint is in `_hint`, the names in `details.didYouMean` or `details.required`. The exit code stays `2`, and `4` for an unknown command.
5. The CLI corrects nothing and runs nothing.
6. The refusal of an unknown option names the option and never its value.

## Consequences

- A script that read the sentence of a refused line under `--json` reads `details.message` now.
- `-n100` is refused as `-n…`, because what follows the letter may be a value.
- A name with another word for the same thing is not alike. `--chat` for `--channel` gets the required options, which name it.

## Rejected

- **Running the nearest command.** A typo in the name of a command that deletes something must not choose one.
- **A list of synonyms.** It would be a second set of names to keep, and the help already has the first.
