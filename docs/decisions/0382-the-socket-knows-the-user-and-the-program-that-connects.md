---
title: "ADR 0382 — The socket knows the user and the program that connects"
description: "unixPeerOf also names the user and, on macOS, the version of the process from its audit token; verifyPeerApp compares that version after codesign, and serveNode hangs up on users who are not allowed."
type: decision
status: accepted
amends: ["0376"]
created: 2026-12-24
updated: 2026-12-24
---

# ADR 0382 — The socket knows the user and the program that connects

**Relations:** Serves **I5**, **I12**, **I13**. Amends [ADR 0376](0376-the-runtime-parses-http-and-stitchkit-accepts-the-unix-connection.md), decision 3 and its first consequence.

## Context

A service keeps a secret that the programs of the person must not read. Under the person's own account it cannot: whatever that account may read, every program of it may read. So the service runs as another user, and its callers are then of a user that is not its own.

Measured on macOS 27 without administrator rights: the system does not list the open sockets of another user's process, so `loopbackPeerOf` cannot find such a caller over TCP. On a Unix socket the kernel does name it, `proc_pidpath` tells its program, and `codesign` checks it.

ADR 0376 also left a gap. A process ID names whatever the process has become: between the connection and the check of the signature a program could replace itself with the real app by `exec`.

## Decision

1. On macOS the peer is read as an audit token (`LOCAL_PEERTOKEN`) and not as a process ID. `UnixPeer` has the user, `uid`, and `pidVersion`, a number macOS changes each time a process starts another program. Linux has the user in the same structure as before and no such number, so it is `null` there.
2. `verifyPeerApp` asks for the number again after `codesign`. When it is still the one of the connection, `codesign` looked at the program that connected. `codesign` itself takes only a process ID; the other way, the Security framework through `bun:ffi`, would be a second implementation of the check with a dozen foreign calls.
3. `serveNode({ unix: { path, mode, allowedUids } })` hangs up on a connection of any other user before it reads a byte. The rights of a socket file know an owner, a group and everybody, but not one other person. A caller the kernel does not name is refused as well, and a runtime that cannot ask refuses the option at the start.
4. The directory of the socket stays writable by its owner alone. Another user only has to enter it.

## Consequences

- A program that replaces itself before the service accepts the connection is still taken for what it became. It runs as an allowed user and gets one blind call; the app still asks for Touch ID before a decision that matters.
- `loopbackPeerOf` keeps answering `undefined` for a process of another user.
- The number comes from `proc_pidinfo`, whose structure has a fixed size; another size gives no number, and the check then refuses.
