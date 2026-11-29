---
title: "ADR 0338 — stitchkit/tools/toolkit stays free of the ai peer"
type: decision
status: accepted
created: 2026-11-29
updated: 2026-11-29
amends:
  - "0017"
  - "0284"
---

# ADR 0338 — `stitchkit/tools/toolkit` stays free of the `ai` peer

**Relations:** Amends [ADR 0017](0017-typed-tool-context.md) (`mountAgent` is removed from `Toolkit` / `createToolkit`) and [ADR 0284](0284-the-tools-barrel-loads-no-optional-peer.md) (`stitchkit/tools/toolkit` requires only `@modelcontextprotocol/server`, not `ai`). Applies [ADR 0122](0122-optional-peer-surfaces-are-proven-from-artifacts.md), [ADR 0199](0199-one-owner-per-name-and-one-way-per-job.md) and [ADR 0336](0336-agent-runtime-owns-its-step-loop-behind-one-model-port.md). Serves **I7**, **I8**, **I14**.

## Context

[ADR 0017](0017-typed-tool-context.md) introduced `createToolkit<AppContext>()` so an application can pin its tool-wiring context once across MCP, agent, and CLI surfaces. [ADR 0284](0284-the-tools-barrel-loads-no-optional-peer.md) moved `createToolkit` onto `stitchkit/tools/toolkit` as a two-peer subpath requiring both `@modelcontextprotocol/server` and `ai`, because at that time `mountAgent` (which builds a Vercel AI SDK `ToolSet`) was the only agent-tool mount.

[ADR 0336](0336-agent-runtime-owns-its-step-loop-behind-one-model-port.md) introduced peer-free `mountAgentTools` (`AgentToolSet`) as the canonical contract-to-agent projection and moved AI SDK interoperability to the dedicated leaf `stitchkit/tools/agent`. `Toolkit<TContext>` already exposes `mountAgentTools` alongside `mountMcp`, `buildMcpServer`, `createMcpHandler`, `createStdioMcpServer`, and `createCli`, yet kept `mountAgent` from `./agent`. As a result, any application using `createToolkit<AppContext>()` for MCP, CLI, and native `agent-runtime` tools was still forced to install `ai` — both at runtime (ESM chunk graph) and at type-check time (`import type { ToolSet } from 'ai'` in `tools/toolkit.d.ts`).

## Decision

Remove `mountAgent` from `Toolkit<TContext>` and `createToolkit<TContext>()` so `stitchkit/tools/toolkit` stays completely free of the `ai` optional peer in both built `.js` chunks and emitted `.d.ts` declarations:

- `Toolkit<TContext>` keeps `mountMcp`, `mountAgentTools` (both `(config)` and `(services, config)` overloads), `buildMcpServer`, `createMcpHandler`, `createStdioMcpServer`, and `createCli`.
- `stitchkit/tools/toolkit` requires only `@modelcontextprotocol/server` as an optional peer (for its MCP server methods).
- Callers that specifically need a Vercel AI SDK `ToolSet` use `mountAgent` from `stitchkit/tools/agent` (the single owning subpath for the `ai` tool adapter, per I8).
- No deprecation shim or compatibility wrapper is kept on `Toolkit` (I8).

## Proof

- `packages/core/scripts/check-agent-runtime-clean.mjs` includes `'entrypoints/tools/toolkit'` in `PEER_FREE_AGENT_ENTRIES`, failing the build if either the `.js` chunk graph or `.d.ts` declaration closure of `stitchkit/tools/toolkit` imports `ai` or any forbidden external AI/provider SDK.
- `packages/core/scripts/consumer-lane/optional-peer-matrix.mjs` bundles, declaration-checks, and executes `tools-toolkit` inside the `mcp-only` fixture (where `ai` is absent and `@modelcontextprotocol/server` is the sole installed optional peer), and verifies the `minimal` fixture missing-peer refusal names `@modelcontextprotocol/server`.
- `packages/core/scripts/consumer-lane/fixtures/mcp-only/src/mcp-leaf.mjs` and `mcp-leaf-types.ts` exercise `createToolkit`, `createMcpHandler`, and `mountAgentTools` at runtime and under strict `NodeNext` (`skipLibCheck: false`) without `ai` installed.

## Consequences

- Breaking minor of the evolving `stitchkit/tools/toolkit` entrypoint: `Toolkit['mountAgent']` is removed.
- Applications migrating off `ai` while keeping `createToolkit<AppContext>()` replace `tools.mountAgent(...)` with `tools.mountAgentTools(...)` for peer-free agent tools (or call `mountAgent` from `stitchkit/tools/agent` if they still drive an AI SDK loop).
- Only `stitchkit/tools/agent` and `stitchkit/agent-runtime/ai-sdk` remain in the `ai` optional-peer surface.
