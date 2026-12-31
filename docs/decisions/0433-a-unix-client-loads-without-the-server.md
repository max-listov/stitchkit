---
title: "ADR 0433 — A Unix client loads without the server"
description: "stitchkit/unix-client exports the one Unix transport for a program that only calls a service, and node:http is loaded by the first request on Node, never on Bun."
type: decision
status: accepted
amends: ["0116"]
created: 2026-12-30
updated: 2026-12-30
---

# ADR 0433 — A Unix client loads without the server

**Relations:** Amends [ADR 0116](0116-a-selected-unix-transport-never-becomes-tcp.md), which exports the transport only beside a server. Follows [ADR 0307](0307-a-handler-runs-without-node-and-a-bridge-carries-requests.md), which did the same for the handler. Serves **I8**.

## Context

A small program that calls a service of its machine took the transport from `stitchkit/server`, and with it the whole server. Many such programs run at once, each with its own copy in memory. On Node the choice was `stitchkit/node`, which does not load without `srvx`.

## Decision

1. `stitchkit/unix-client` exports `createUnixClientTransport`, its error and its types. It loads on Bun and Node without a peer.
2. `stitchkit/server` and `stitchkit/node` keep the same exports of the same implementation. A program that serves and calls has one import, and nobody has to migrate.
3. `node:http` is asked for by the first request on Node, through `process.getBuiltinModule`. Bun dials by itself and never loads it.
4. What a client checks of a socket stands apart from the locks and process checks of the side that binds it.
5. A test walks the imports of the entry and refuses anything but `node:fs` and `node:path`.

## Measured

Objects in memory after `import()` in an empty process and a collection, Bun 1.4.5 on Linux:

| Loaded | Objects |
|---|---:|
| `stitchkit/http` and `stitchkit/server`, before | 44 148 |
| `stitchkit/http` and `stitchkit/unix-client` | 19 305 |
| `stitchkit/http` alone | 16 874 |
| Zod, `ky`, `node:fs` and `node:path` | 10 671 |

## Rejected

- **Put the transport into `stitchkit/http`.** That entry loads in a browser and in React Native, where there is no `node:fs`.
- **Move it out of `stitchkit/server`.** Every program that serves and calls would have to change an import and gain nothing.
