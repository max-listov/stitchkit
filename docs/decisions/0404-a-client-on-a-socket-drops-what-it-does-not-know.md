---
title: "ADR 0404 — A client on a socket drops what it does not know"
description: "An event and an acknowledgement are read by a client as an HTTP answer is: an unknown key is dropped, the rest is checked. A question to the client and everything a server reads stay strict."
type: decision
status: accepted
amends: ["0069", "0356"]
created: 2026-12-26
updated: 2026-12-26
---

# ADR 0404 — A client on a socket drops what it does not know

**Relations:** Serves **I3**. Amends [ADR 0356](0356-tolerant-client-response-reading-and-contract-mismatch.md), which gave this rule to HTTP answers and stream items, and [ADR 0069](0069-realtime-contracts-validate-without-owning-delivery.md), which validated both directions of a socket alike.

## Context

An app on a phone or a desktop is updated by its owner, not by the server. Since ADR 0356 a new field in an HTTP answer does not break such an app. The same field in a socket event did: `bindRealtimeClient` parsed by the author's strict schema, the handler was not called, and the screen stopped changing without an error anybody saw. One contract had two rules for one change.

Moving the rule showed a defect in it. `{ id } | { id, name }` tells its branches apart by refusing unknown keys. Without that refusal the first branch took every value, and `name`, known to both sides, was dropped.

## Decision

- **One rule, one owner.** `internal/forgiving-schema.ts` derives the forgiving view. HTTP answers, stream items, socket events and acknowledgements are read through it.
- **The rule is public.** `forgivingSchema` of `stitchkit/contract` gives the view of any schema. A watched read hands its value over unread, and so does an answer an application carries itself. Without the function each of them would need a copy of the rule.
- **A client is forgiving about news and answers.** This covers an event without `ack`, the acknowledgement of `request()` and the one given to an `emit` callback.
- **A question stays strict.** An event with `ack` that a server sends asks the client to act. Acting with a part of the question ignored is worse than a refusal, and here the refusal reaches whoever asked. An event without `ack` has no way back, so rejecting it helps nobody.
- **A server stays strict.** It is updated first and answers for what it stores.
- **A union tries the author's branches first,** then the forgiving ones, those with more required fields before the others. A discriminated union has one branch by name, and an exclusive one would count a value twice, so both keep one branch per option.

## Consequences

- A command sent as an event without `ack` runs on an older client without the field that client does not know. A field that must not be ignored goes into a new event, or behind a literal generation, which is still refused.
- An older client that sends an object back returns it without the dropped field. A room where that loses something still needs a protocol number.
- When a forgiving union fits two branches that require the same number of fields, the first one wins and an optional field of the other is dropped. This needs a new field in the same value; without one the author's branch is taken.
- A refinement that fails inside a plain union is reported as `invalid_union`, with both readings beneath it.

**Rejected:**

- An option on `bindRealtimeClient`. Whoever forgets it learns so from an app that is already released.
- Reading the value inside `createWatchClient`. The client keeps the parts of a value that did not change, so a screen redraws only what did; a parse would make every part new. It would not serve a value from elsewhere either.
