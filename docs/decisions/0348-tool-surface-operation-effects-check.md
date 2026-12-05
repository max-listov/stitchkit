---
title: "ADR 0348: Explicit operation effect gate in checkToolSurface"
description: Add an optional operationEffects check to checkToolSurface in stitchkit/testing enforcing explicit effect ('read' | 'write') on every POST/PUT/PATCH/DELETE operation with a fail-closed ratchet debt registry, and document createToolInvoker caching by permission shape.
type: decision
status: accepted
created: 2026-12-05
updated: 2026-12-05
---

# ADR 0348 — Explicit operation effect gate in checkToolSurface

Serves **I2**, **I8**, **I9**, **I12**, **I14**.

## Context

`defineContract` and `defineRuntimeTool` already support `effect: 'read' | 'write'`, and `requireContractOperationEffects` validates one contract at a time, but declaring `effect` remained opt-in across an application's tool surface. In a consuming project, adding a `POST` read operation with a JSON request body (for example filtered search or chunk retrieval) without declaring `effect: 'read'` caused access policies and audit layers to infer `write` from the HTTP method, generating large volumes of spurious mutation audit rows and requiring write-level grants for read-only calls.

`checkToolSurface` in `stitchkit/testing` already owns the canonical surface-hygiene gates (including `getReads` for auditing `GET` operations). Leaving every application to write its own contract-effect check would duplicate surface inspection logic outside the owning primitive (I8).

Separately, consumers using `createToolInvoker(services, config)` with principal-filtered service lists recreated the invoker inside every RPC handler, re-collecting tools and validating unique tool names across the full surface (~100–350 ms CPU on 100–150 tool surfaces) on every call rather than caching compiled invokers by permission shape.

## Decision

1. **Add `operationEffects` to `TOOL_SURFACE_CHECK_NAMES` and `ToolSurfaceCheckConfig` (`stitchkit/testing`).**
   - Append `'operationEffects'` as the eighth member of `TOOL_SURFACE_CHECK_NAMES`, widening `ToolSurfaceCheckName` and `ToolSurfaceCheckReport['checks']`.
   - Export `ToolSurfaceOperationEffectsConfig` (`{ readonly debts: Readonly<Record<string, string>> }`) from `stitchkit/testing` and accept `operationEffects?: true | ToolSurfaceOperationEffectsConfig` on `ToolSurfaceCheckConfig` (literal `true`, not `boolean`):
     - omitted → check outcome is `'skipped'`;
     - `true` → strict zero-debt enforcement;
     - `{ debts }` → ratchet mode allowing named legacy operations with non-empty reasons.

2. **Require explicit `effect: 'read' | 'write'` on every `POST`, `PUT`, `PATCH`, and `DELETE` operation.**
   - Inspect every deduplicated contract operation and runtime tool across root `services`, `runtimeTools`, and named `mcpSurfaces` via `collectSurfaceOperations`.
   - Exclude `GET` (owned by `getReads`) and `HEAD`.
   - Read `effect` directly from the contract method or runtime tool identity — never accept `tool.annotations.readOnlyHint` or `isReadOnlyOperation` as a substitute for explicit `effect`.

3. **Fail closed on malformed config, invalid metadata, and stale or unsafe debt keys.**
   - Validate raw config and `debts` directly with plain-object prototype checks (rejecting `Map`/`Set`/`Date`/inherited-prototype objects), `Object.entries`, and `Map` (rather than `z.record()`, which drops `"__proto__"` and accepts empty string keys): reject non-plain-object config, unknown config keys, non-plain-object `debts`, empty/whitespace debt keys (reported on `subject: 'debts'`), non-string or empty reasons, stale or unknown keys (catching `"__proto__"` and `"constructor"`), debts on `GET` (directing callers to `getReads`), debts on `HEAD`, and debts on operations that now declare `effect`.
   - Emit fail-closed findings on missing or invalid HTTP methods and invalid `effect` values (never excused by `debts`).

4. **Document `createToolInvoker` compilation cost and caching pattern without runtime heuristics.**
   - Document in `createToolInvoker` JSDoc and the MCP/agents guide that construction compiles the full surface eagerly, and show the `Map<shapeKey, ToolInvoker>` pattern keyed by permission shape with per-call `options.context` and shared `access: { gate }` — without adding global caches, `WeakMap` trackers, or `NODE_ENV` console warnings inside the core.

## Consequences

- **Breaking on stable `stitchkit/testing` (minor release, ADR 0198 / I14):** Widening the closed `TOOL_SURFACE_CHECK_NAMES` tuple adds `'operationEffects'` to `ToolSurfaceCheckName` and `ToolSurfaceCheckReport['checks']`. Consumers with exhaustive `Record<ToolSurfaceCheckName, ...>` maps or exact-key snapshots of `report.checks` must add the `'operationEffects'` entry. Existing callers of `checkToolSurface` / `assertToolSurface` that omit `operationEffects` continue to pass with `report.checks.operationEffects.status === 'skipped'`.
- Existing applications can enable `operationEffects: { debts }` immediately to prevent new unlabeled `POST`/`PUT`/`PATCH`/`DELETE` endpoints and ratchet legacy entries down to `operationEffects: true`.
- Starter contracts declare `effect: 'write'` on mutating endpoints immediately; enabling `operationEffects: true` in the starter's `tool-surface.ts` follows after the core minor is published so starter builds never outrun published `stitchkit`.
