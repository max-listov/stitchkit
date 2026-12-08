---
title: MCP protocol semantics
description: Deterministic discovery, routing metadata, caching and capability boundaries.
type: architecture
status: active
created: 2026-08-09
updated: 2026-12-08
---

# MCP protocol semantics

## Deterministic surface

Framework-owned contract tools, runtime tools and resources preserve declaration
order across HTTP and stdio. Tool manifests preserve mount order;
`listToolNames` is a sorted diagnostics view, and raw SDK registrations remain
consumer-owned. Modern
`2026-07-28` requests are validated by the SDK before the StitchKit runner.
Negotiated era and validated MCP request metadata are projected into
both `RequestEvent.mcp` and the typed per-call `context.mcp` seen by managed
handlers, lifecycle and hooks. The host-supplied `clientInfo` is operational
attribution only; routing headers and client self-description are never treated
as application identity, authorization or tenant selection.

Generic wait, download, upload and multimodal view-file operations use ordinary runtime-tool
definitions on the managed path. MCP and Agent therefore share one neutral,
validated operation plus canonical lifecycle, hooks, cancellation and
introspection. Their direct `mount*` forms remain explicit raw MCP presentation
adapters over the same mechanics. View-file batches additionally share one
total byte budget and retain structured per-item failures beside valid media.

A contract endpoint may declare a tool view (`withToolView`, ADR 0196). The MCP,
agent and CLI runners are built as the tool surface: they merge the view's input
`defaults` into the arguments before the contract's one parse, and after the full
output is validated they project or slice the answer and validate it against the
view's schema. Every advertised schema — MCP `outputSchema`, the input
`default`, the catalog stamp and the surface snapshot — is read through
`toolSurfaceOutputSchema`, the one function that knows the view. HTTP, OpenAPI,
the typed client and `createToolInvoker` never apply it.

## Catalog stamp

A consumer holds its own copy of the catalog, and from inside that copy a change
on the server is invisible. A session that listed the tools hours ago sends
arguments the contract no longer has, is refused, and reads the refusal as a
fault in the source — because nothing in the refusal mentions the catalog.

So every advertised tool and every tool result carries
`_meta["stitchkit/catalog"] = { digest, tools }`: the fingerprint of the exact
advertised surface (`mcpCatalogStamp`), covering each tool's name, description,
input schema, output schema, annotations and `ui` resource. A consumer stores the stamp
when it lists, compares it on responses it was already receiving, and so learns its copy
is stale **without making a request to find out** — including on the refusal a
stale copy causes, which is when the question actually gets asked.

`createMcpHandler` sends the same stamp of the surface each request was served from as
the `stitchkit-catalog` response header, on the `initialize` answer included (the SDK
assembles that result and leaves no `_meta` to fill), unless the handler has `rawTools`
or `discovery`, which are outside the digest. An MCP client connection with a `catalog` store reads it
there and mounts its stored `tools/list` result while the stamps agree: the stored entry,
every tool in it and their number must match the announced stamp, and a listing is stored
only under the same proof, so a rolling deploy that answers `initialize` and `tools/list`
from two builds stores nothing (ADR 0293).

`notifications/tools/list_changed` is the push-shaped answer to dynamic tool-list
changes. By default `createMcpHandler` is stateless — a fresh server per request, no
session, no retained stream — so it carries the catalog stamp on responses instead and
refuses `discovery`. When a caller opts into `createMcpHandler({ sessions })`
(ADR 0355), each bounded in-memory session owns an `McpServer` and a `GET` SSE stream
capable of delivering `notifications/tools/list_changed` (for example when
`discovery: { mode: 'lazy' }` reveals tools via `tool_search`). Under `discovery`, no
catalog stamp is advertised because each session lists its own subset (ADR 0293);
without `discovery`, stateful `POST` responses still carry `stitchkit-catalog`. The
rule in *Cache policy* below is unchanged: no list-change capability is advertised
without an implementation.

The stamp is computed once per prepared surface, not per request, and covers the
tools the framework advertises. Raw SDK registrations (`rawTools`) stay
consumer-owned and are outside it.

## Cache policy

Caching is explicit. `McpServerSharedConfig.cache.operations` maps to SDK v2
operation cache hints. `McpResourceDef.cacheHint` controls one resource.
Omission means zero/private, including prepared surfaces. Unbounded dynamic
identity-selected factories are forced to zero/private; a finite `surfaces`
registry is the only identity-selected form that may receive positive hints.

StitchKit never infers freshness from determinism and never advertises
list-change or subscription capability without an implementation. A cacheable
response must preserve the same semantic ordering; auth values and per-call
context never enter a shared descriptor.

## Apps and multimodal output

MCP Apps remain an optional adapter over `@modelcontextprotocol/ext-apps`.
`ui://` resources preserve their MIME type, CSP/domain metadata and `_meta.ui`;
raw multimodal tool content remains available through the deliberate raw escape
hatch. The optional Apps dependency may carry its own historical transitive SDK,
but StitchKit source and public declarations expose only v2 server types.

Framework-owned contract and runtime tools advertise the exact declared output
schema. Modern `2026-07-28` responses carry the validated JSON value directly as
`structuredContent`, including arrays, scalars and `null`; no framework wrapper
changes its shape. The official SDK owns legacy-era wire adaptation. A tool
without an output contract has neither `outputSchema` nor `structuredContent`.

## Trace propagation

Framework-owned MCP handlers read only the SDK v2 public request `_meta` and
its standard propagation keys. A valid MCP `traceparent` is authoritative for
that invocation; when absent, HTTP keeps the enclosing request trace and stdio
opens a root. A present invalid value opens a fresh root rather than falling
back to a possibly unrelated HTTP parent. `tracestate` is accepted only beside
a valid MCP parent, while bounded `baggage` may accompany either path.

The MCP request context is established before validation, lifecycle and hooks;
the existing tool runner then opens its normal child span. Parallel calls share
only the caller-provided trace id and retain separate span/context records.
Propagation values are correlation data, never auth or routing identity, and
their contents are not projected into standard audit events. Multi-round input
does not seal trace metadata into `requestState`: every attempt uses the
metadata on that request.
