---
title: "ADR 0415 — A generated client calls a named service through one function of Foundation types"
description: "serviceCalls adds StitchServiceTransport to a generated Swift client: a connection that knows services by name is one function, the generator refuses what such a call cannot carry, and a live feed keeps its state current while a connection is replaced."
type: decision
status: accepted
amends: ["0371"]
created: 2026-12-28
updated: 2026-12-28
---

# ADR 0415 — A generated client calls a named service through one function of Foundation types

**Relations:** Serves **I1**, **I8**. Amends [ADR 0371](0371-one-schema-is-one-swift-type-across-a-client.md).

## Context

An app on a phone reaches its service through a relay that signs in with a key, knows services by name and has no address to send HTTP to. A generated client already takes any `StitchTransport`, but the files are compiled into the app. A package with such a connection cannot conform to a protocol it has never seen, so every app would write the same translation, and each would decide anew which failure may be repeated.

Such a relay also closes every stream after some time, 15 minutes in the one that was measured. The reader of a live feed called its state old at that moment, although the next connection stood 50 milliseconds later.

## Decision

1. **The joint is one function with types of Foundation only:** service, operation, payload, whether it streams, and a timeout go in; a status and a stream of bytes come out. A package offers a method of that form without knowing of the client.
2. **Failures cross it as `URLError`.** Nothing sent is `.cannotConnectToHost`, no answer in time is `.timedOut`, a later end is `.networkConnectionLost`. They become `unreachable`, `timedOut` and `interrupted`, so what is repeated is decided in one place. Any other error is the connection's own, reaches the caller unchanged and is not repeated.
3. **A refusal of the service is an answer.** Its status and body come back also when a stream was asked for.
4. **`serviceCalls` names the services, and the generator checks them.** A named call has only a body, so an operation that is no `POST`, or that has path parameters, is refused with its name when the client is generated and not on somebody's phone.
5. **A request says how long the other side may take,** never longer than the contract gives the operation. The client still ends the call itself.
6. **A lost connection makes a feed old after a second, or at once when the next attempt fails.** Only the reader of a feed can open a stream again unnoticed: it knows that the first item is the whole state. A connection therefore never reopens a stream by itself, and other streams end with `interrupted`.

## Consequences

- One generated client serves a Mac over a Unix socket and a phone over a relay. The same checks run over `URLSession`, a socket and named calls.
- Keys, addresses, compression and versions of the other side belong to the connection. None of them has a parameter here.
- A service that restarts within a second is not seen as away. `followLiveFeed` in TypeScript still reports each break: its `phase` is about the connection.
- A contract meant for a relay has its streams as `POST`.

## Alternatives

- **A protocol in a package of its own.** Both sides would depend on it, and the generated client would lose its freedom from dependencies.
- **HTTP inside the named call.** The relay would have to carry paths and headers it has no rights for, and rights are given by operation.
- **An error type of the client.** The package of the connection cannot name it.
