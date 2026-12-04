---
title: "ADR 0345: One read-only rule across client replay, MCP annotations, CLI views, and contract validation"
description: One canonical isReadOnlyOperation rule governs HTTP client network-failure replay, MCP readOnlyHint publication, and CLI refused-view withholding; direct contradictions between effect and tool.annotations fail at declaration time.
type: decision
status: accepted
amends: ["0287"]
created: 2026-12-04 20:22 +08:00
updated: 2026-12-04 20:22 +08:00
---

# ADR 0345 — One read-only rule across client replay, MCP annotations, CLI views, and contract validation

Serves **I1**, **I2**, **I8**, **I9**. Amends [0287](0287-a-read-says-it-reads-on-every-tool-surface.md).

## Context

Under ADR 0287, tool surfaces derived `readOnlyHint` and CLI refused-view withholding from
`annotations.readOnlyHint`, `effect`, `annotations.destructiveHint`, and `method === 'GET'`, while
the typed HTTP client (`declaredReplay` / `replaysAfterNetworkFailure`) checked only `idempotent`,
`effect === 'write'`, and `GET`/`HEAD` without consulting `tool.annotations`.

A `GET` endpoint declaring `tool: { annotations: { readOnlyHint: false } }` (without `effect`) was
therefore treated as non-read-only on MCP and CLI, yet automatically replayed up to two extra times
by the typed HTTP client after a network failure — re-running side-effecting or billed `GET`
operations. In addition, the two surfaces disagreed on priority when `effect` and
`tool.annotations` directly contradicted each other (for example `effect: 'write'` with
`readOnlyHint: true`, or `effect: 'read'` with `readOnlyHint: false`).

## Decision

1. **One canonical read-only predicate (`isReadOnlyOperation` in `stitchkit/contract`).** Every
   consumer — typed HTTP client replay (`createClient` over `fetch` and `createHttpClient`), MCP
   `readOnlyHint` publication, CLI refused-view withholding, and tool surface gates — calls the
   same predicate:
   - `effect === 'write'` → `false` (even on `GET` / `HEAD`);
   - `annotations?.destructiveHint === true` → `false`;
   - explicit `annotations?.readOnlyHint` → that boolean;
   - `effect === 'read'` → `true` (including on `POST` / other methods);
   - otherwise `method === 'GET' || method === 'HEAD'`.
   The predicate never throws so foreign discovered MCP tools with arbitrary annotation combinations
   can still be classified fail-closed.

2. **Client network-failure replay reads `isReadOnlyOperation`.** Explicit `endpoint.idempotent`
   still wins in both directions (`idempotent: true` replays an idempotent write; `idempotent: false`
   disables replay on any read). When `idempotent` is omitted, `isReadOnlyOperation` decides:
   - `GET`/`HEAD` declaring `effect: 'write'`, `tool.annotations.readOnlyHint: false`, or
     `tool.annotations.destructiveHint: true` is never replayed;
   - non-`GET`/`HEAD` operations declaring `effect: 'read'` or `tool.annotations.readOnlyHint: true`
     are replayed after network failures unless `idempotent: false` is set;
   - ordinary unflagged `GET`/`HEAD` reads and unflagged non-`GET`/`HEAD` mutations leave
     `createHttpClient({ retry: { methods } })` free to apply the caller's method policy.

3. **Direct `effect` ↔ `annotations` contradictions fail at declaration time.** `defineContract`,
   `defineRuntimeTool`, and `runtimeToolMountable` refuse three contradictory combinations:
   - `effect: 'read'` with `annotations.readOnlyHint: false`;
   - `effect: 'write'` with `annotations.readOnlyHint: true`;
   - `effect: 'read'` with `annotations.destructiveHint: true`.
   Declaring `GET` with `annotations: { readOnlyHint: false }` and no `effect` remains valid so
   mutating `GET` endpoints can still opt out cleanly while tracking migration debt; `effect: 'write'`
   is the canonical declaration.

## Consequences

- **Breaking for contradictory declarations:** contracts or runtime tools that combine `effect`
  with a contradicting `readOnlyHint` or `destructiveHint` now throw at definition/mount time
  instead of diverging across transports.
- **Safer default for `GET` with `readOnlyHint: false` or `destructiveHint: true`:** HTTP clients
  stop retrying those endpoints automatically after network errors.
- **`POST` reads replay by default unless `idempotent: false`:** operations declaring `effect: 'read'`
  or `readOnlyHint: true` on `POST` get the same network-failure resilience as `GET` reads.
