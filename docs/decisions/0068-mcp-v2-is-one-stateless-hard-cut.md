---
title: MCP SDK v2 is one stateless hard cut
description: Adopt split SDK v2 packages, one stateless transport and explicit modern protocol policies.
type: decision
status: accepted
supersedes: ["0015", "0049"]
amendedBy: ["0355"]
created: 2026-08-09
updated: 2026-12-08
---

# 0068 — MCP SDK v2 is one stateless hard cut

## Context

The MCP TypeScript SDK v2 split its server and client packages, made stateless
HTTP the stable application boundary and introduced protocol `2026-07-28`.
Stitchkit's previous surface still carried a monolithic SDK dependency,
stateful/session options and framework-owned compatibility choices. Keeping both
eras as parallel framework APIs would duplicate lifecycle, OAuth, schema and
tool execution paths. The official SDK already owns the supported legacy wire
codec, so the framework needs one API and one explicit negotiation policy.

## Decision

Stitchkit uses the split TypeScript SDK v2 packages and protocol `2026-07-28`.
HTTP is stateless only and exposes one closeable `{ fetch, close }` handler
(amended by ADR 0355: stateless remains the default when `sessions` is omitted, while
`createMcpHandler({ sessions })` allows opt-in bounded in-memory Streamable HTTP sessions over
`WebStandardStreamableHTTPServerTransport` to support lazy tool discovery and
`notifications/tools/list_changed` over `GET` SSE).
The official SDK may serve its supported legacy stateless era through the same
handler, but Stitchkit keeps no v1 API, alias or shim.
This official dual-era boundary remains the default while the SDK's own v2
client still opens in the legacy era unless version negotiation is explicitly
enabled. Removing it would reject otherwise supported hosts without making the
framework core cleaner; applications that control every host can select
`legacy: 'reject'`.

Modern cache hints, routing metadata and MRTR are explicit policies on the same
contract/runtime surface. OAuth uses deterministic pre-registered → CIMD →
explicit-DCR resolution; CIMD is the default and DCR is opt-in.

## Consequences

- Consumers migrate imports and route/shutdown ownership in one breaking minor.
- Static descriptors may be prepared once; per-request auth/context never is.
- Unsupported continuity/subscription capability is neither emulated nor
  advertised.
- Legacy support is an SDK-owned wire codec only: it adds no Stitchkit session,
  compatibility wrapper or second framework API.
- Consumer migration is mechanically documented with before → after examples
  and verified from packed Bun and Node projects.

This supersedes ADR 0049's remaining stateful option while preserving its
restart-safe stateless rationale.
