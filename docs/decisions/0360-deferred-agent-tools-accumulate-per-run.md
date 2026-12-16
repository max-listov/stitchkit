---
title: "ADR 0360 — Deferred Agent tools accumulate per run with append-only wire order and deterministic LRU eviction"
description: "Amend ADR 0129 so createDeferredAgentToolSurface accumulates searched tools across steps within one run, preserves append-only activeTools wire order for prompt-cache stability, evicts least-recently-used tools deterministically at budget ceilings, and replaces DeferredAgentToolEvent.replacementTools with evictedTools."
type: decision
status: accepted
amends: ["0129"]
amendedBy: ["0361"]
created: 2026-12-14
updated: 2026-12-16
---

# ADR 0360 — Deferred Agent tools accumulate per run with append-only wire order and deterministic LRU eviction

**Relations:** Amends [ADR 0129](0129-deferred-agent-tools-are-durable-direct-activation.md) (replacing per-step selection replacement with bounded cumulative same-run activation and append-only wire ordering while preserving v1 durable search receipts, per-run/per-surface isolation, and zero process-local unlock state). Serves **I8**, **I10**, **I14**, **I15**.

## Context

Under ADR 0129, every `tool_search` turn replaced the entire previously selected tool set for the next step, and `buildActiveToolSpecs` emitted `request.tools` in catalog declaration order rather than `prepareStep.activeTools` order. On multi-step workflows that sequentially discover and combine several deferred tools, that forced repeated `tool_search` rounds for tools already discovered earlier in the same run and shifted tool indices on the wire, invalidating provider prompt-cache prefixes on almost every step.

## Decision

1. **Single cumulative activation model (no parallel `replace` toggle, I8):** `createDeferredAgentToolSurface` reconstructs the active selected set by replaying all valid same-`(runId, surfaceKey)` `DeferredAgentToolReceiptSchema` v1 receipts across `messages` in chronological order, with zero process-local mutable unlock state.
   - `NO_MATCH` and `SELECTION_REFUSED` receipts (`selected: []`) leave already-activated tools intact; malformed, unknown-name, cross-run, and cross-surface receipts still fail closed.
   - Base tools (`[search, ...alwaysOn, ...pins]`) are validated first against `maxActiveTools` and `maxSchemaBytes` and are excluded from selected slots during `prepareStep` replay (while `tool_search` excludes static `surface.alwaysOn` since dynamic `pins` depend on per-step `PrepareStepInput`), so searching an always-on or pinned tool never consumes a `maxSelectedTools` slot or double-counts schema bytes.
2. **Append-only wire order for prompt-cache stability:** Newly admitted tools are appended to the end of `selected`, and re-searching or calling an already-active tool refreshes its LRU recency without moving its index. `buildActiveToolSpecs` preserves the exact order of `prepareStep.activeTools` (deduplicated and filtered by own declared tools) so `request.tools` grows append-only (`[search, ...alwaysOn, ...pins, ...selected]`) across steps.
3. **Deterministic multi-ceiling LRU eviction (I10):** Both `assistant` `tool-call` parts and non-search `tool` `tool-result` parts refresh `lastUsed` for active selected tools (processed before search receipts in the same `tool` message so parallel `[tool_a(), tool_search('b')]` keeps `tool_a` warm). When admitting a new tool would exceed `maxSelectedTools`, `maxActiveTools`, or `maxSchemaBytes`, previously admitted tools from earlier steps are evicted in ascending `lastUsed` order (tie-break: earliest insertion) until all three ceilings hold (amended by [ADR 0361](0361-agent-history-stays-append-only-for-preserved-thinking.md): on Anthropic an evicted tool stays declared with `defer_loading` and can no longer execute). Parallel searches within one step never evict each other and are capped deterministically in call order; if a newly selected tool cannot fit even alongside `base` alone, `prepareStep` fails closed with `AgentContextOverflowError`.
4. **Honest telemetry (`DeferredAgentToolEvent`):** Replace the obsolete `replacementTools: number` field on `DeferredAgentToolEvent` with `evictedTools: number` (total evictions observed during durable replay for the step; `0` on search events).

## Consequences

- Multi-step runs discover each needed deferred tool once and keep provider prompt-cache prefixes intact until a budget ceiling requires eviction.
- `DeferredAgentToolReceiptSchema` v1 stays unchanged, so stored runs, crash recovery, and conversation branching remain wire-compatible while cross-run and cross-surface isolation stay fail-closed.
- Breaking default change on evolving `stitchkit/agent-runtime` (cumulative selection, `activeTools` wire ordering in `buildActiveToolSpecs`, and `DeferredAgentToolEvent.evictedTools`), documented in `CHANGELOG.md` and `docs/guide/upgrading.md`.
