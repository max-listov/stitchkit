---
title: "ADR 0376 — The runtime parses HTTP and StitchKit accepts the Unix connection"
description: "serveNode({ unix }) accepts connections itself, reads the peer's process from the kernel and gives each connection to node:http, so a caller is known without an HTTP parser, a proxy or a secret of ours."
type: decision
status: accepted
amends: ["0347"]
amendedBy: ["0382", "0429"]
created: 2026-12-23
updated: 2026-12-23
---

# ADR 0376 — The runtime parses HTTP and StitchKit accepts the Unix connection

**Relations:** Serves **I5**, **I8**, **I12**, **I13**. Amends [ADR 0347](0347-unix-socket-peer-credentials-boundary.md), decision 2.

## Context

A service on the owner's machine has calls that only the owner's app may make. The kernel knows which process holds the other end of a Unix connection, but `Bun.serve({ unix })` does not give the accepted connection away. ADR 0347 therefore left the question to a native shell.

Since then two consuming projects solved it in the same way. A small socket server stands in front of `Bun.serve`, asks the kernel for the process ID, adds it to each request as a header next to a secret only this process knows, and passes the request on to a second, inner socket. It works, but the front has to read HTTP: find the end of each head, count the body, refuse what it cannot frame. An error there lets a caller smuggle a request past the header.

Measured on Bun 1.4.5: an HTTP server of `node:http` takes a connection somebody else accepted (`server.emit('connection', socket)`, a documented use), and serves it with keep-alive, pipelining, streaming, back-pressure and cancellation. An accepted `node:net` socket has its descriptor.

## Decision

1. `serveNode` gets `unix`. A `node:net` server accepts, StitchKit reads the peer, and the runtime's own HTTP server gets the connection. There is no second socket, no secret and no HTTP parser of ours, which was the reason of ADR 0347 to refuse.
2. The peer is read once per connection, when it is accepted, and reaches the handler as a request attribute (`unixPeerOf(ctx)`) and not as a header. (amended by ADR 0429: a connection that leaves HTTP has no handler with a request, so `onUpgrade` gets the peer itself.) There is nothing for a caller to forge.
3. It is read with `getsockopt` through `bun:ffi`: `LOCAL_PEERPID` on macOS, `SO_PEERCRED` on Linux. (amended by ADR 0382: macOS is asked for the audit token, which also names the user and the version of the process.) Both are one integer or three, checked against the return value. On Node there is no way to call them, and the answer is `undefined`, never a guess.
4. `createServer({ unix })` stays on `Bun.serve` and still knows no peer. It is the faster server and most sockets need only the rights of their file. Both bind through one owner, `server/unix-listen.ts`.
5. Knowing the process is not trusting it. `verifyPeerApp` checks the signature of the running process with `codesign`, against a requirement anchored in Apple's root, the developer's Team ID and the bundle identifier. It checks the process and not its file, because an update replaces the file while the old program runs.

## Consequences

- A process ID names a process for a moment. Between accepting the connection and checking the signature the process could replace itself with the real app by `exec`, with its request already sent. (amended by ADR 0382: `verifyPeerApp` refuses a process that did so after the connection was accepted.) Such a program already runs as the user and gets one blind call; the owner's app asks for Touch ID before a decision that matters.
- `serveNode({ unix })` needs `srvx`, like every `serveNode`.
- The descriptor of an accepted socket is not in Bun's types. If a later Bun hides it, `unixPeerOf` answers `undefined` and callers are refused; `tests/node-unix-peer.test.ts` fails then.
