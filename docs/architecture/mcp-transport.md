---
title: MCP transport
description: Stateless-by-default HTTP, opt-in bounded stateful HTTP sessions, and stdio ownership on the TypeScript SDK v2.
type: architecture
status: active
created: 2026-08-09
updated: 2026-12-08
---

# MCP transport

## Ownership

StitchKit owns the contract/runtime tool runner and creates a fresh SDK server
for each stateless HTTP request, opt-in stateful HTTP session, or stdio connection.
The official `@modelcontextprotocol/server` v2 factories own JSON-RPC parsing,
protocol-era negotiation, cancellation and transport shutdown.

`createMcpHandler` returns one `McpHttpHandler` with `fetch` and idempotent
`close`. `createMcpHttpRoute` is the only application route adapter: it registers
all required HTTP methods and delegates to `fetch`. `createStdioMcpServer`
returns an `McpStdioHandle`; stdout belongs exclusively to JSON-RPC.

## State boundary

By default, HTTP is request-isolated: StitchKit keeps no protocol session map, event
store, session id, resumable SSE cursor or auth value between requests. Prepared
static/finite descriptors are immutable and may be shared; server, auth-derived
context, lifecycle and tool-call context are fresh. Arbitrary auth-dependent
surface factories are rebuilt and never cached by identity.

`legacy: 'serve'` asks the official SDK to support its legacy stateless opening
on the same endpoint. `legacy: 'reject'` requires the modern era. This boundary
does not add a second framework API; it remains the default because the SDK v2
client opens in the legacy era unless its caller enables version negotiation.

When a caller explicitly passes `sessions: McpHttpSessionConfig<TAuth>` (ADR 0355),
`createMcpHandler` opts into bounded in-memory Streamable HTTP sessions over
`WebStandardStreamableHTTPServerTransport` so per-session tool visibility
(`discovery: { mode: 'lazy' }`) and `notifications/tools/list_changed` over `GET` SSE
work over HTTP. Every session is bound to a non-empty `principal(auth)` verified in
constant time (`secretsEqual`) on every `GET`, `POST`, and `DELETE` (returning a
uniform `404` on mismatch or unknown/expired IDs), bounded by `maxSessions` (default
`1024`) and `idleTtlMs` (default `1_800_000`), and torn down cleanly on `DELETE` or
`handler.close()`. Stateful HTTP sessions refuse `legacy: 'reject'`, flush `GET` SSE
headers immediately with a spec-valid comment preamble (`:\n\n`), and keep no
resumable event store.

## Security and shutdown

Authentication and RFC 9728 challenges run before SDK dispatch. Optional Host
and Origin allowlists protect the public Fetch boundary. Without explicit
allowlists, a present Host must match the request URL and a present Origin must
be same-origin; absent Origin remains valid for non-browser MCP hosts. A trusted
gateway must reconstruct the public URL or supply exact allowlists rather than
trust arbitrary forwarded headers. Malformed content, invalid protocol headers
and hostile routing metadata fail before lifecycle or handlers.

`onTransportRejected` observes rejected HTTP/protocol requests without entering
tool lifecycle. It receives a cloned response and is an audit sink only, never a
new authentication or routing source.

Application shutdown closes the HTTP/stdio handle. Closing rejects new work,
aborts in-flight transport work and is safe to call more than once.
