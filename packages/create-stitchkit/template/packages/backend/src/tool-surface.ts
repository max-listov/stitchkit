import { join } from 'node:path';
import { appDeclaration, appVersion } from '@app/config/declaration';
import { type Board, boardEvents, type PostNote } from '@app/shared';
import type { EventPayloads } from 'stitchkit/live';
import { createEventBus } from 'stitchkit/server';
import type { ToolSurfaceCheckConfig } from 'stitchkit/testing';
import type { BoardRuntime } from './lib/board';
import { createBoardService } from './transport/board-service';
import { createSystemService } from './transport/system-service';

export const TOOL_SURFACE_BASELINE_PATH = join(
  import.meta.dirname,
  'tool-surface.baseline.json',
);

function createInMemoryBoard(): BoardRuntime {
  const events = createEventBus<EventPayloads<typeof boardEvents>>({
    topics: boardEvents.topics,
  });
  const notes: Board['notes'] = [];
  return {
    events,
    read: () => ({ notes: [...notes], total: notes.length }),
    post: async (input: PostNote) => {
      notes.unshift({
        id: '00000000-0000-4000-8000-000000000001',
        body: input.body,
        postedAt: '2026-01-01T00:00:00.000Z',
      });
      return { notes: [...notes], total: notes.length };
    },
    close: async () => {
      events.clear();
    },
  };
}

/**
 * Env-free contract services and tool-surface gate configuration backed by
 * `stitchkit/testing` (`assertToolSurface` / `computeToolSurfaceRatchet`).
 */
export async function createToolSurfaceConfig(): Promise<ToolSurfaceCheckConfig> {
  const services = [createSystemService(), createBoardService(createInMemoryBoard())];
  return {
    services,
    getReads: {
      registry: {
        reads: ['board.list', 'system.status'],
        debts: {},
      },
    },
    cliCallable: {
      config: {
        name: appDeclaration.identity.slug,
        version: appVersion,
        services,
        access: { open: 'local-operator' },
      },
    },
    noRefs: true,
    outputJsonSchema: true,
    operationEffects: true,
    deadReferences: {
      includeDescriptions: true,
    },
    schemaRatchet: {
      baseline: { path: TOOL_SURFACE_BASELINE_PATH },
      updateCommand: 'bun run surface:ratchet',
    },
  };
}
