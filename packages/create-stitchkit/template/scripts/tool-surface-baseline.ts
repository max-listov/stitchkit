#!/usr/bin/env bun
/**
 * Recompute and write the committed tool-surface schema ratchet baseline.
 * Run `bun run surface:ratchet` after an intended tool-surface change and
 * review the diff in `packages/backend/src/tool-surface.baseline.json`.
 */
import { computeToolSurfaceRatchet, writeToolSurfaceBaseline } from 'stitchkit/testing';
import {
  createToolSurfaceConfig,
  TOOL_SURFACE_BASELINE_PATH,
} from '../packages/backend/src/tool-surface';

const snapshot = computeToolSurfaceRatchet(await createToolSurfaceConfig());
await writeToolSurfaceBaseline(TOOL_SURFACE_BASELINE_PATH, snapshot.baseline);
console.log(
  `Wrote tool-surface baseline (${snapshot.baseline.agentSchemaBytes} agent schema bytes) to packages/backend/src/tool-surface.baseline.json`,
);
