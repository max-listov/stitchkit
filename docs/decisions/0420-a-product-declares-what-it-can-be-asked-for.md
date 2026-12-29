---
title: "ADR 0420 — A product declares what it can be asked for"
description: "stitchkit/spoken-commands: commands with live names declared beside the function that runs them, one contract for every product, no model in the kit."
type: decision
status: accepted
amendedBy: ["0425"]
created: 2026-12-28
updated: 2026-12-28
---

# ADR 0420 — A product declares what it can be asked for

**Relations:** Serves **I1**, **I3**, **I4**. Amended by [ADR 0425](0425-a-contract-of-many-products-lets-their-refusals-through.md).

## Context

An assistant that hears people had the commands of other products written into itself: their names, their devices, which word becomes which field. Each new device needed a change in two programs. Several consuming projects need the same thing: a room to enter, a programme of a dishwasher, an app to open.

An endpoint could have carried the words, beside its `tool` options. It cannot: a contract is written ahead, and a device appears when somebody plugs it in.

## Decision

1. **A command is declared with its function.** The slots give the function its types. Lists and ranges are functions that are asked for every list and every call.
2. **The list is data, and a call is checked against the list of that moment.** Both are made by the same code, so a call cannot be accepted for something the list does not offer. The check and the start of the function are in one turn of the event loop: nothing can be unplugged between them.
3. **What cannot be completed is not offered.** A choice that leaves a required slot empty is not listed, and a command without choices neither. The reader never has to find that out by calling.
4. **One contract for every product:** `list`, `run`, `watch` under the prefix `spoken`. The reader has one client and knows no product. It is HTTP only: an agent that holds the tools of a product does not need its voice beside them.
5. **The revision is a digest of the content,** not a counter. A product that restarts with the same list does not make every reader read it again.
6. **A product speaks English only, and the client knows the language of the person.** The examples of a command are one English list beside its function. An answer is a code with data and English text, a refusal likewise (amended by [ADR 0425](0425-a-contract-of-many-products-lets-their-refusals-through.md): also a refusal the product made itself). The call does not carry a language, so a product has nothing to choose by it.
7. **The kit calls no model and holds no phrase.** Choosing the command, the confidence of that, and the rights of the person belong to the assistant.
8. **The confirmation is a field of the call,** `confirmed`, with the refusal code that already exists. The header `x-stitchkit-confirmed` is for a program that repeats any request it did not make up; this reader builds its calls with a typed client.

## Consequences

- The entrypoint starts as evolving.
- A client without words of its own for a code translates the English text.
- The lists are read synchronously. A product that has to ask something else for its names keeps the answer in memory and calls `changed()`.
- The answers take unknown fields, so an older reader keeps working with a newer product. A new kind of slot would still be a break.
- A list the product built wrong fails as a whole and says where. A command left out in silence would look like a device that is not there.

## Alternatives

- **Phrases and answers by language, in the product.** Every product would hold every language, and a new one would change all of them. The client translates once for all.
- **A `voice` field of an endpoint.** Fixed when the contract is written, and it would need rules that turn words into fields sent to the assistant. Now that is an ordinary function in the product.
- **Every device declares its commands.** Three hundred lamps would give three hundred times "switch on", and the assistant would have to choose among them.
- **A counter as the revision.** It starts again with the process, so it needs a second value to tell one life from another.
- **Refuse a duplicate name.** Two lamps called "lamp" are a fact of a home. The assistant asks which one.
