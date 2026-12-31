---
title: "ADR 0440 — A connection is closed before it loses a message"
description: "A Socket.IO connection that has reached the limit of unsent bytes is cut off at once on Bun and on Node, and the server is told. It never stays open with a message missing, and never grows without a limit."
type: decision
status: accepted
created: 2026-12-30
updated: 2026-12-30
---

# ADR 0440 — A connection is closed before it loses a message

**Relations:** Extends the composition of [ADR 0020](0020-raw-websocket-lane.md). Serves **I9**, **I10**, **I13**.

## Context

A server that sends faster than a client reads has to keep the rest. The two engines below `createSocketIOServer` did this in opposite ways, and both were wrong.

Bun keeps 16 MiB for a connection. Above that `send` returns `0` and the message is gone. `@socket.io/bun-engine` does not read the result, so the connection goes on without the message, and neither side learns of it. A product sent 32 answers of 1 MB to a client with 4 MB/s, and 6 of them never arrived. On Node the queue has no limit at all: every message arrives, and one client that stopped reading can fill the memory.

## Decision

1. `createSocketIOServer` has `unsent.limitBytes`, 16 MiB by default, with one meaning on Bun and on Node. What the engine queues and what the socket below it holds count together, for a WebSocket and for polling.
2. At the limit the connection is cut off, and what is unsent is forgotten. A client then has what every reconnecting client has: an end it can see, and a new beginning at which it asks for the present state. A message that is missing inside a living connection can be found by nobody.
3. The amount is compared before a message is added. So one message larger than the limit still arrives, and a connection takes at most the limit and one message.
4. The server is told with `unsent.onExceeded`, before the close, while the socket and its identity can still be read. Without it there is a line of `console.warn`, without the identity. The id of the Engine.IO connection is in neither: who knows it can take over the session.
5. A WebSocket ends with `terminate`, not `close`. The frame of `close` waits behind all that is unsent: with 64 MiB and 500 KB/s the client learned of the end after two minutes, and its requests ran into their timeouts before. The client sees the code 1006 and no reason. The server knows the reason and tells it.
6. Bun gets the same number as its own limit, so it never drops first. It has one number for all WebSockets of a server, so `composeWebSocketHandlers` takes the largest of its lanes, and refuses a smaller one in the tuning.

## Considered

- **`closeOnBackpressureLimit` of Bun.** It tells the server nothing, and does not exist on Node.
- **`close` with a reason first, and `terminate` when the client does not take it.** After `close` Bun calls the socket closed, and `terminate` does nothing any more, while the connection goes on sending.
- **Only a setting for the limit.** A higher number makes the loss rarer and leaves it silent.
- **Keeping what does not fit and sending it later.** That is a limit in another place, or none.
- **No limit on Node by default, as before.** Then one server behaves in two ways, and the unsafe one is the one nobody hears of.

## Consequences

On Node a client that falls 16 MiB behind is now closed. A server that sends more than that at once sets a higher limit, or sends in parts and waits for an acknowledgement. Volatile events count too on Bun: its engine always calls itself writable, so Socket.IO does not leave them out for a slow client.

Proven by `packages/core/tests/socket-io-unsent.test.ts` on Bun and by `packages/core/scripts/node-smoke-unsent.mjs` on Node.
