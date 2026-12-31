---
title: "ADR 0442 — A step says what was made, and of what"
description: "tool.shown.made names each work of a program and gives its values, each with a type and under a key of the program's own. The types are the vocabulary of stitchkit/fields. A line of a step may have 64 KB."
type: decision
status: accepted
created: 2026-12-31
updated: 2026-12-31
---

# ADR 0442 — A step says what was made, and of what

**Relations:** Amends [ADR 0409](0409-a-command-tells-the-environment-that-started-its-agent.md). Serves **I3**, **I8**.

## Context

A step says what a command did and which file came out. It does not say what the file was made of and with which settings. The environment that shows the files to a person wants to keep that for every one of them, whatever program made it, and an agent that writes it down by hand forgets some of it.

A reader cannot put it together from the arguments. A program calls its work by a name of its own, starts it with one command, waits with another and fetches the file with a third.

A fixed list of fields, such as a model, a prompt and a price, fits one kind of program. The next one has a material and a tolerance, and the list would grow with every program while its readers wait for a new version.

## Decision

1. **A value has a type, and its name belongs to the program.** `made.values` is a record: the key is the program's and stays the same, the type is one of seven. A type says how a value is written, added and laid out: `text`, `number`, `money`, `date`, `choice`, `file`, `relation`. What the value is about is known to the program and to the person who reads it.
2. **A type is vocabulary and not a domain.** StitchKit has no model of anybody's domain ([PRINCIPLES](../PRINCIPLES.md)). That a sum of money is added by its currency is as general as that a date has an order. A type is added when a value cannot be written, added or laid out as one of the seven, and never for what it is about.
3. **The types have an entrypoint of their own**, `stitchkit/fields`, which loads in a browser: the reader of a step, the check of a file and a page read a value by one implementation. It also reads the fields that a person describes at the top of a file, `readFields`, and a value by such a field, `readAs`. A description never changes what was said: a value that cannot be read without a loss is shown as what it is.
4. **The author is read strictly and the reader is lenient.** A description with an unknown type or a hole that leads nowhere is an error that names the field. A value from another version loses only what does not hold. A type nobody knows is shown by its `text`, so a new type always has one.
5. **Outside `values` is only what every work has:** `ref`, `refScope`, `state`, `error`, `startedAt`, `endedAt`. `state` is always described, because a default of `succeeded` would call a work finished that a command only stopped waiting for.
6. **A work is known by the program and its `ref`.** An answer without a `ref` tells of no work, because the reader would count it again with each command that names it. `refScope: 'global'` says that no other machine has another work of this name.
7. **What is not known is absent.** There is no `null` and no empty text, and `0` is a measured zero. Money is a decimal text with its currency, so that a sum is exact.
8. `made` is a part of `tool.shown`, data like the rest of it, so it travels from a server with the tool and is checked against the same schemas. One reading serves the step and `describeToolCall`. In the step it is always a list: one command can start many works.
9. After `--wait` the step joins two descriptions by `ref`, and their values by key: the first answer has what was asked, the last one how it ended. The other parts of a step still come from the operation that was waited for, as ADR 0409 says.
10. The writer makes the paths whole, because the reader does not know where the command ran. It does not read the files: a digest is told when the program has it.
11. A line has up to 64 KB, for texts are long. When it is longer, a list gives up its rows, then the longest texts their ends, then the works at the end go. The step says `cut` on the text and `madeMore`, and its state, code and time are never lost for it.

## Rejected

- **Named fields for a model, a prompt and a price.** They were written first and replaced before a release. Every new kind of program would have needed a new version of the contract.
- **A type for an address, a check box or a person.** An address is a text that a reader can open. A check box has no word for "not known", which a `choice` has.
- **All arguments as values.** The first secret that nobody thought of would be in the file.
- **Several lines for one step.** Lines of parallel commands mix, and a reader would have to wait for the rest of them.

## Consequences

- The form of `shown` is strict, so a reader with an older version refuses a description that has `made` as a whole. The reader is updated before the programs.
- A reader that keeps a buffer of 8 KB for a line has to take 64 KB.
- A key of `values` is a contract of the program: whoever keeps the values finds them by it. The name shown to a person may change at any time.
