---
title: "ADR 0401 — A ready part is code a project owns"
description: "The owner's sign-in and the inquiries of visitors come to a project as files and named changes, at its creation or later, and a change without a place writes nothing."
type: decision
status: accepted
created: 2026-12-26
updated: 2026-12-26
---

# ADR 0401 — A ready part is code a project owns

**Relations:** Serves **I8**. Extends [ADR 0399](0399-a-new-project-chooses-its-database.md) with layers that may come later.

## Context

A small site needs a contact form, a page only its owner opens, and a message about a new inquiry. Each project wrote them again, and the same places went wrong each time: a limit that counted the web role instead of the visitor, a message lost while the receiver was away, an error nobody hears with a screen reader.

These are product code. The fields, the words, the limits and the look are different in every project. The framework holds no domain model ([ADR 0002](0002-generic-core.md)), and a component with a setting for every difference is harder to change than its source.

## Decision

A part is a layer of the starter, like a database. `--with owner,inquiries` lays it at creation; `create-stitchkit add <part>` lays it over a project somebody already works on.

- **New files** belong to the project from then on. A later version of the scaffolder does not touch them.
- **Changes** in existing files are written as a `.diff` and found by the lines around them, not by their numbers. One that is already there is skipped.
- **All or nothing.** Every change is computed first. When one has no place, nothing is written, and the command prints each refused change so that it can be made by hand. The next run counts it as made.
- **One owner for each mechanism.** The generic half stays in StitchKit: the password hash, the signed cookie, the limiter, the outbox of messages, the address of the visitor. The form with errors is in the starter itself, because every form needs it.
- **The same code for both databases.** Only the store of a part has two versions. In SQLite a part keeps a record of migrations of its own, so its numbers never meet those of the project.

There is one owner, with a password in the environment as a hash. A list of users is a product of its own.

Rejected:

- A package `stitchkit/inquiries`. It would carry a domain model, and the first other field would need an option.
- Parts in every new project, switched off. A site without a form would carry its code.
- A three-way merge. It hides a conflict inside a file; a refusal names it.
- Removing a part by command. The project owns the code and may have built on it.

## Proof

`packages/create-stitchkit/tests/parts.test.ts` covers the refusals. `scripts/starter-parts.ts` adds both parts to a project that has a feature of its own, on SQLite and on PostgreSQL, and asks the running application through its web role: forged addresses, a repeated inquiry, a receiver that is away, a restart, and the message that arrives after it.

## Consequences

- A fix in a part reaches new projects only. The changelog of the scaffolder names it, and the author applies it.
- A part follows the places it changes: moving one in the template breaks the part in the same check.
