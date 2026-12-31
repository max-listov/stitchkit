---
title: "ADR 0438 — A program answers its host by one contract"
description: "stitchkit/program-host holds the schemas and operations between a program in which agents work and the host that shows it. The program keeps its data and its server; who may call and the word of the owner are the module's."
type: decision
status: accepted
created: 2026-12-30
updated: 2026-12-30
---

# ADR 0438 — A program answers its host by one contract

**Relations:** Builds on [ADR 0330](0330-a-contract-operation-declares-its-refusals.md), [ADR 0420](0420-a-product-declares-what-it-can-be-asked-for.md). Serves **I1**, **I3**, **I8**.

## Context

A host shows what agents do in other programs and lets a person answer what they ask for there. Its contract was written by hand in four places: in the host and in three programs. The copies had drifted. None of the programs took the signature of a phone, one could not take an answer at all, and one had no lasting permissions. Each had its own way to make sure that a yes on its socket was the word of the owner, which is the part that must not be wrong.

## Decision

1. `stitchkit/program-host` has the schemas of both sides: an action, a question, a permission, an answer, and what a program brings by itself. The strict and the lenient form are made from one description. A program is checked with the first, and a host reads with the second.
2. The words are those of any program. An action has a `place`, a `view` of it and a `point` on that view, and a question is found by its `id` alone. The older fields named a page, a tab and a profile, which a messenger had to fill with something else.
3. The operations are given as endpoints for a contract of the program, and `createProgramHost` as handlers for it. It opens no server, because a program has one already, with other operations for its own app. The program may extend an action and the filters of the list, and its Swift client is made from that same contract.
4. The program keeps the actions, the questions and the permissions. The module has what is the same everywhere: the caller has to be a process of the same user, a feed tells only what is new, and `take` is called only after the owner has confirmed the very question that still stands.
5. A question that a lenient reader cannot show whole stays, and is no longer `decidable`. A yes would allow what nobody has read.
6. A program with a `socket` names the contract by its number in its file, and `registerProgram` writes it. A program that has only a name and a command needs none. `ProgramRegistrationSchema` itself does not ask for the number, so files written before are still recognised when a program is removed.
7. `take` gets the very content that the owner confirmed, how they confirmed it, and the process that brought the answer. What was shown, what is kept and what stands in the journal are then the same.
8. What is allowed already is part of the state of a conversation, and is revoked by its `id` without the owner. A revocation only makes less.
9. `resolveConversationId` answers `undefined` when two runtimes are named in the environment. One was started by the other, and nothing says which one runs the command. What the host knows of the session settles it, and also corrects a server that outlived its conversation.

A stream of an operation with `refuses` was wrapped in an async generator, whose `return` waits for an open `next`. The source did not hear that its reader had left until it had something to say. A feed kept such readers for good. For the questions to the owner this meant that an app which had been closed was still counted as listening and was not started again. The wrapper is a plain iterator now.

## Rejected

- **A server of the module's own.** The program would have two sockets, or its app could not use the one it has.
- **Permissions kept by the module.** What a permission means is known to the program alone, and `stitchkit/local-service` already keeps those that are the same everywhere.
- **The older field names beside the new ones.** The number of the contract separates the two, and a host can read the old form for as long as it needs to.
- **`null` beside an absent field.** Two ways to say that something is not known would reach every reader. `expiresAt` of a permission is the exception: there `null` is an answer, and has to be said.
- **The host as the source of the owner's words.** Whoever holds the socket would choose what the owner reads.
