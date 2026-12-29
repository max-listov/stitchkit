---
title: "ADR 0422 — A step says why a command was refused"
description: "The last line of a step has the error text in one line, without the value a refusal quotes, and only when it quotes no argument that the description does not show."
type: decision
status: accepted
amends: ["0409"]
created: 2026-12-28
updated: 2026-12-28
---

# ADR 0422 — A step says why a command was refused

**Relations:** Serves **I1**, **I8**. Amends [ADR 0409](0409-a-command-tells-the-environment-that-started-its-agent.md).

## Context

A command that did not do what it was asked told the environment a code alone. An agent gave a command an option it does not have, the terminal said `Unknown option "--priorities"`, and the person who watches the agent read `BAD_REQUEST` six times. The program knew the sentence and kept it to itself.

An error text is written for whoever called. It often quotes what was given: `--count expects a whole number, got "…"`. The file of steps is read by another program, and ADR 0409 lets nothing of the arguments into it that the operation does not name in `shown`.

## Decision

1. **The line that ends a refused or failed step has `reason`,** one line of at most 200 characters, a text or a wording per language as `name` is. `code` stays what it was.
2. **A command line that was refused is told without the value.** The place that writes the refusal gives both texts, so `CliArgumentError` has `reason` beside `message`. The name of an option stays: without it the sentence says nothing.
3. **An error of the operation is told as the command prints it,** after `errors` renamed its code or hid its text. An unexpected error is `Internal server error` there too.
4. **A text that quotes an argument is left out whole,** unless the line shows that argument by its description, or the description has a case for it as the action of the call. The arguments are looked for as words, in any case of letters, however deep in a structure, and also as JSON and as an address write them.
5. **`refuse` and `fail` of `startCliStep` take one object,** `{ code, reason, output }`. The code and the reason are two texts, and by position one could stand for the other.

## Consequences

- A program that wants `There is no shop "north"` told describes the shop: `place: '{input.shop}'`.
- The check knows the arguments and nothing else. An error text that names a key from the environment, or a part of an argument, is a defect of the error: the terminal shows it as well.
- An answer with an exit code, and an answer that could not be printed, have no `reason`. The first is no error, and the second is one of the presentation.

## Rejected

- **To put `…` in place of the value.** The text around it can still say what the value was, and a sentence with a gap reads as one the program wrote.
- **To tell only the refusals of the command line.** Most refusals are rules of the program, and their texts are written for a person already.
- **A list of names that are secret.** It would leak the first one nobody thought of, which is why ADR 0409 has `shown`.
