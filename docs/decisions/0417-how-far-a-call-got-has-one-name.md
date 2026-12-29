---
title: "ADR 0417 — How far a call got has one name"
description: "DeliveryState in stitchkit/primitives replaces the delivery types of the Unix client and of the device relay, with the values the Unix client already had."
type: decision
status: accepted
created: 2026-12-28
updated: 2026-12-28
---

# ADR 0417 — How far a call got has one name

**Relations:** Serves **I8**.

## Context

A call that failed may be sent again or may not, and that depends on how far it got. The Unix client said `not-dispatched`, `possibly-dispatched`, `response-received`; the device relay said `not-sent`, `unknown`, `delivered`. The three states are the same. A consuming project that uses both had to translate, and a third set of words grew there.

## Decision

1. **One type and one schema, `DeliveryState` and `DeliveryStateSchema`, belong to `stitchkit/primitives`.** The types of the Unix client and of the relay are gone, with no alias.
2. **The words are those of the Unix client.** They say what is known: `possibly-dispatched` warns where `unknown` only shrugs, and `delivered` was said of an answer, not of a delivery. They also stand in a stable entrypoint and in more code, so fewer callers change.
3. **An error keeps its own codes.** `DELIVERY_UNKNOWN` and `UNIX_DELIVERY_UNCERTAIN` name a failure; `delivery` answers another question.

## Consequences

- `stitchkit/server` and `stitchkit/node`, both stable, lose the name of a type. The values of `UnixClientTransportError.delivery` stay.
- Code that compares `DeviceRelayError.delivery` with a text changes that text. The compiler points at each place.
- The reason Telegram gives for a send that failed stays apart: it has more to say than how far the call got.

## Alternatives

- **Keep both and offer a function that translates.** Two names for one concept stay, and every new transport picks a side.
- **New words for both.** Every reader of the Unix client would change for no gain in meaning.
