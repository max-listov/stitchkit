#!/usr/bin/env bun
/**
 * Recompute and write the committed tool-surface schema ratchet baseline.
 * Run `bun run surface:ratchet` after an intended tool-surface change and
 * review the diff in `packages/backend/src/tool-surface.baseline.json`.
 */
import { computeToolSurfaceRatchet, writeToolSurfaceBaseline } from 'stitchkit/testing';
import { createSurface } from '../packages/backend/src/surface';
import {
  TOOL_SURFACE_BASELINE_PATH,
  toolSurfaceConfig,
} from '../packages/backend/src/tool-surface';

const surface = await createSurface();
const snapshot = computeToolSurfaceRatchet(toolSurfaceConfig(surface.features));
await surface.close();
await writeToolSurfaceBaseline(TOOL_SURFACE_BASELINE_PATH, snapshot.baseline);
console.log(
  `Wrote tool-surface baseline (${snapshot.baseline.agentSchemaBytes} agent schema bytes) to packages/backend/src/tool-surface.baseline.json`,
);
