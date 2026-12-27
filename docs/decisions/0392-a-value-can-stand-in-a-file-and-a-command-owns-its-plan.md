---
title: "ADR 0392 — A value can stand in a file, and a command owns its plan"
description: "--field@=FILE gives any option of a CLI the text of a file, and a native command may answer --dry-run with a plan of its own."
type: decision
status: accepted
created: 2026-12-25
updated: 2026-12-25
---

# ADR 0392 — A value can stand in a file, and a command owns its plan

**Relations:** Serves **I2**, **I9**, **I10**. Extends the grammar of [ADR 0310](0310-one-model-for-cli-invocation-and-json-schema-keywords.md).

## Context

A consuming project sends a page of half a million characters through its CLI. `--source "$(cat page.html)"` runs into the limit of one argument, and the shell drops the newlines at the end. The same project has a command that compares two sides and knows what it would send and delete, but `--dry-run` belongs to the framework, which prints the arguments and never asks the command.

It solved both in front of the parser, by rewriting `argv`. Every project with a long value or a real plan would do that again.

## Decision

1. `--field@=FILE` takes the value from a file, `--field:@=FILE` takes JSON from it. The marks stand in the name, as `:=` does, so a value that begins with `@` is text and needs no escape.
2. The value is all of the text, with its newlines and a byte order mark. It is then read as if it had been written on the line: a number, one element of an array, a leaf of an object.
3. The file is read last. A line with an unknown option, or one that asks for help, opens nothing.
4. A missing file, a folder, bytes that are not UTF-8 and more than 16 MiB are refusals with exit code 2. The refusal names the path and never quotes the text.
5. A native command may have `dryRun` beside `handler`. It runs instead of it, with the same schema, presentation and exit code. Without it `--dry-run` prints the arguments that were read.

## Consequences

- An option of the framework takes no file: `--json@=x` is refused, as `--json:=true` is.
- A pipe such as `<(command)` is refused, because only a regular file can be read whole within a limit.

## Rejected

- **`--field @file`.** A handle such as `@anna` would need an escape, and a caller that forgets it reads a file.
- **A `dryRun` flag in the context of `handler`.** A handler that does not look at it would do the work that the person asked only to see.
