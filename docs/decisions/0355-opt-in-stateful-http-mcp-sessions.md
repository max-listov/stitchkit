---
title: Opt-in bounded stateful HTTP MCP sessions for lazy tool discovery
description: Allow createMcpHandler to opt into principal-bound, bounded in-memory Streamable HTTP sessions so HTTP clients can use lazy tool discovery and receive notifications/tools/list_changed over GET SSE.
type: decision
status: accepted
amends: ["0068"]
created: 2026-12-08
updated: 2026-12-08
---

# 0355 — Opt-in bounded stateful HTTP MCP sessions for lazy tool discovery

**Relations:** Amends the HTTP-stateless-only clause of [ADR 0068](./0068-mcp-v2-is-one-stateless-hard-cut.md). Stateless HTTP remains the default when `sessions` is omitted; all other decisions in ADR 0068 (split SDK v2 packages, single `{ fetch, close }` handler, OAuth resolution, explicit cache/MRTR policies) remain unchanged.

## Context

Large MCP surfaces (hundreds of contract tools) impose substantial prompt-token overhead when every client receives the full `tools/list` schema up front. StitchKit already supports opt-in lazy tool discovery (`discovery: { mode: 'lazy', initialTools, searchToolName, maxResults }`) on stateful mounts (`mountMcp`, `buildMcpServer`, `createStdioMcpServer`), where hidden tools start disabled on the session's `McpServer`, `tool_search` reveals matches for that session only, and `server.sendToolListChanged()` emits `notifications/tools/list_changed`.

Consuming projects serving MCP over HTTP via `createMcpHandler` could not use lazy discovery because ADR 0068 restricted `createMcpHandler` to stateless per-request execution (`Mcp-Session-Id` absent, no `GET` SSE stream for server-initiated notifications). Forcing applications to hand-wire `@modelcontextprotocol/server`'s `WebStandardStreamableHTTPServerTransport` outside `createMcpHandler` would duplicate Host/Origin validation, RFC 9728 auth challenges, `onTransportRejected`, catalog stamps, error mapping, bounded session caps, principal binding, and shutdown teardown.

## Decision

1. **Stateless stays the default.** Calling `createMcpHandler` without `sessions` keeps the exact stateless SDK v2 request factory from ADR 0068: no session map, no `Mcp-Session-Id`, no `GET` SSE stream, and `discovery` remains refused at compile time (`discovery?: never`) and synchronously at runtime (`TypeError`).
2. **Opt-in bounded stateful sessions via `sessions: McpHttpSessionConfig<TAuth>`.** Export `McpHttpSessionConfig<TAuth>` (`{ principal: (auth: TAuth) => string; maxSessions?: number; idleTtlMs?: number }`) from `stitchkit/tools/mcp`. When `sessions` is provided, `createMcpHandler` manages in-memory Streamable HTTP sessions over `@modelcontextprotocol/server`'s `WebStandardStreamableHTTPServerTransport` with cryptographic `Mcp-Session-Id` values (`crypto.randomUUID()`), supporting `POST initialize`, `GET` SSE notifications (including `notifications/tools/list_changed` for `discovery: { mode: 'lazy' }`), and `DELETE`.
3. **Fail-closed security and principal binding (I10, I12).** Host/Origin validation and `auth(request)` run on every request before session routing. `sessions.principal(auth)` is required and must return a non-empty string (`403` fail-closed otherwise). Every request presenting `Mcp-Session-Id` (`GET`, `POST`, `DELETE`) verifies the caller's principal against the session owner with `secretsEqual`; unknown, expired, or wrong-principal session IDs all return an identical `404` (`Session not found`) without creating a session or disclosing whether another principal's session exists.
4. **Bounded memory and timers (I9, I10).** `maxSessions` (default `1024`, validated with `assertPositiveSafeInteger`) reserves slots synchronously before async transport initialization (`503` when full, after validating `Accept`/`Content-Type`/bounded 4 MiB body/JSON/`isInitializeRequest` so rejected requests consume zero slots). `idleTtlMs` (default `1_800_000`, validated with `assertTimerMs`) evicts idle sessions lazily on requests and via a single unref'd earliest-expiry timer while protecting in-flight `POST` tool streams (including SSE response streams) and without letting an idle `GET` SSE stream pin a session past `idleTtlMs`. `handler.close()` tears down every active and initializing session and awaits completion.
5. **Immediate SSE header flush for `GET`.** Because `WebStandardStreamableHTTPServerTransport.handleGetRequest` returns an initially empty `ReadableStream` and HTTP servers such as `Bun.serve` buffer response headers until the first chunk, the stateful `GET` SSE response emits one spec-valid SSE comment frame (`:\n\n`) on stream start so clients and reverse proxies receive `200 OK` headers immediately before the first notification.
6. **Protocol and catalog-stamp consistency (I8, I9).** Combining `sessions` with `legacy: 'reject'` is refused at compile time and synchronously at runtime (`TypeError`) because stateful Streamable HTTP relies on the `initialize` handshake and `Mcp-Session-Id`. Construction validates `discovery` fail-closed against static `services` and every entry of `surfaces` (and validates `discovery` shape on dynamic factories). Under `discovery`, no `stitchkit-catalog` header is attached (ADR 0293); without `discovery`, `stitchkit-catalog` is attached to stateful `POST` responses only (never wrapping `GET` SSE).

## Consequences

- HTTP MCP endpoints serving large catalogs can enable `sessions` + `discovery: { mode: 'lazy' }` without leaving `createMcpHandler` or duplicating security and lifecycle wiring.
- Applications that opt into `sessions` accept single-process sticky session affinity (in-memory sessions are lost on process restart or cross-replica routing); stateless deployments remain unaffected and restart-safe by default.
- No distributed session store or resumable event store is introduced in `stitchkit`; deployments requiring multi-node horizontal scaling without sticky routing stay stateless.
