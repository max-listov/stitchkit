---
title: "ADR 0347: Unix socket peer credentials stay outside Bun.serve until the runtime exposes them"
description: Bun.serve({ unix }) exposes neither the accepted socket fd nor OS peer credentials, so stitchkit documents the trust boundary instead of shipping an unverified FFI HTTP parser or proxy.
type: decision
status: accepted
amendedBy: ["0376"]
created: 2026-12-04
updated: 2026-12-04
---

# ADR 0347: Unix socket peer credentials stay outside `Bun.serve` until the runtime exposes them

Serves **I5**, **I6**, **I12**, **I13**.

## Context

Desktop applications running a local control socket over `createServer({ unix })` want OS-verified peer credentials (`uid`, `pid`, and executable path via Linux `SO_PEERCRED` + `/proc/<pid>/exe` or macOS `LOCAL_PEERCRED` / `LOCAL_PEERPID` + `proc_pidpath`) so consent dialogs and call journals can distinguish verified caller identity from self-reported HTTP headers.

Empirical verification on Bun 1.4.5 (`@types/bun` `serve.d.ts:1209` and live Unix-socket probes):

- `Bun.serve({ unix })` returns `server.requestIP(request) === null` on Unix domain sockets and exposes neither the accepted socket file descriptor nor OS peer credentials to `fetch(request, server)`.
- `node:http` servers running on Unix sockets under Bun do not expose a usable `socket._handle.fd`.
- `Bun.listen({ unix })` exposes `socket.fd` only as an undocumented runtime prototype property (absent from `@types/bun` 1.4.5 `Socket` declarations). Exposing per-request peer credentials over it would require either replacing `Bun.serve()` with a custom HTTP/1.1 parser and server or fronting `Bun.serve()` with a second local proxy process, plus unverified platform-specific `bun:ffi` ABI bindings for macOS `LOCAL_PEERCRED`, `LOCAL_PEERPID`, and `proc_pidpath`.

## Decision

StitchKit deliberately **does not** ship a custom HTTP/1.1 server, local proxy wrapper, or `bun:ffi` peer-credential shim around `Bun.serve({ unix })`:

1. Shipping a competing HTTP/1.1 server over `Bun.listen` violates **I5** (do not replace the runtime's HTTP server) and **I6** (keep the core Fetch-clean).
2. Shipping `bun:ffi` bindings over an undocumented `socket.fd` property with unverified macOS struct/ABI layouts violates **I12** and **I13** (never promise security verification across platforms where it is not proven). (amended by ADR 0376: `serveNode({ unix })` reads the peer's process ID through `bun:ffi` from a connection StitchKit accepted, and gives the connection to the runtime's own HTTP server)
3. `extractReportedClient` (`stitchkit/server`, ADR 0346) explicitly marks every header-derived client identity `verified: false`, and `docs/guide/server.md` documents this boundary alongside concrete alternatives:
   - **Upstream runtime requirement:** Bun exposing verified Unix peer credentials (`uid`, `gid`, `pid`) directly on `server.requestIP(req)` or a dedicated `Bun.serve` Unix peer API.
   - **Desktop shell option today:** Applications that require verified caller PID and executable path today should terminate the Unix socket in their native desktop shell (for example Rust or Swift using `LOCAL_PEERPID` + `proc_pidpath` / `SO_PEERCRED` + `/proc/<pid>/exe`) and inject verified metadata over a private internal channel into the StitchKit handler.

## Consequences

- `createServer({ unix })` stays directly on `Bun.serve({ unix })` with zero FFI instability or custom HTTP parser maintenance.
- Consent dialogs and local control journals clearly label header-based attribution as self-reported (`verified: false`) until either Bun provides native peer credentials or the application's native shell performs the OS check.
