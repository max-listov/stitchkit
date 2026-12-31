---
title: "ADR 0429 — The service takes a connection that leaves HTTP"
description: "serveNode({ onUpgrade }) hands an upgraded connection to the application with the caller the kernel named, and ends it within the shutdown of the server."
type: decision
status: accepted
amends: ["0376"]
created: 2026-12-29
updated: 2026-12-29
---

# ADR 0429 — The service takes a connection that leaves HTTP

**Relations:** Amends [ADR 0376](0376-the-runtime-parses-http-and-stitchkit-accepts-the-unix-connection.md), decision 2. Upholds [ADR 0008](0008-thin-wrappers.md). Serves **I5**, **I10**.

## Context

A consuming project carries plain bytes both ways through the Unix socket of its local service: a program asks for `Connection: Upgrade` and speaks another protocol from there on. `serveNode` had no place for it. The project listened on the `node:http` server behind `handle.runtime`, and there three things were missing.

- The caller was unknown. The peer of the connection was put on a request, and an upgrade never becomes one.
- `shutdown()` cut such a connection at once, because no realtime server spoke for it.
- An `error` of the connection ended the process. The HTTP server takes its own listener away when it lets a connection go.

## Decision

1. `serveNode` takes `onUpgrade({ request, socket, peer })`. The application writes the answer and owns the bytes. StitchKit has no protocol of its own there and parses none.
2. `peer` is the one `unixPeerOf` gives for a request, read when the connection was accepted, and `undefined` where nobody could tell. `allowedUids` is applied before a byte is read, so it holds here too.
3. The first bytes of the caller, which may come with the request, are put back into the socket. A handler reads one stream and not a `head` beside it.
4. The connections belong to the realtime phase of `shutdown()`: it waits `realtimeCloseTimeoutMs`, cuts what is left and counts it in `forcedWebSockets`. During the shutdown a new upgrade gets `503`.
5. A handler that fails answers `500` when nothing was written yet, and otherwise the connection is cut. The caller does not see the reason.
6. Without `onUpgrade` and `socket` nothing listens for upgrades, and the runtime gives the request to the routes. It gets their answer, which is `404` for an unknown path, and does not hang.
7. `onUpgrade` and `socket` exclude each other. A realtime server answers every upgrade.

## Consequences

- No route, hook or `wrapFetch` runs before `onUpgrade`. It decides itself who may come in.
- A tunnel that never ends takes the whole `realtimeCloseTimeoutMs` of every shutdown.
- It exists on Node and Bun through `node:http`. `createServer` stays with the WebSocket of `Bun.serve`, which has no such connection to give.

## Rejected

- **A route that answers with an upgrade.** A Fetch `Response` cannot carry a connection, so the route would need a second kind of answer.
- **A WebSocket for the bytes.** Both ends would have to frame them, and a program such as `ssh` that only pipes its input would need a client of ours.
