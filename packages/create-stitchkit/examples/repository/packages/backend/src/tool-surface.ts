import { join } from 'node:path';
import { appDeclaration, appVersion } from '@app/config/declaration';
import { boardEvents, repositoryContract } from '@app/shared';
import { createCliInvoker } from 'stitchkit/cli';
import type { EventPayloads } from 'stitchkit/live';
import { createEventBus, createHandler, implement } from 'stitchkit/server';
import type { ToolSurfaceCheckConfig } from 'stitchkit/testing';
import { createToolInvoker } from 'stitchkit/tools';
import { createBoardService } from './transport/board-service';
import { createSystemService } from './transport/system-service';

export const TOOL_SURFACE_BASELINE_PATH = join(
  import.meta.dirname,
  'tool-surface.baseline.json',
);

const SAMPLE_REPOSITORY_SNAPSHOT = {
  fullName: 'example/repository',
  description: 'Sample cached repository snapshot for offline tool-surface checks',
  htmlUrl: 'https://github.com/example/repository',
  language: 'TypeScript',
  visibility: 'PUBLIC' as const,
  stars: 1,
  forks: 0,
  openIssues: 0,
  commitCount: 1,
  latestCommit: {
    sha: '0000000000000000000000000000000000000001',
    message: 'Initial commit',
    committedAt: '2026-01-01T00:00:00.000Z',
  },
  cache: {
    state: 'fresh' as const,
    fetchedAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2026-01-01T01:00:00.000Z',
  },
};

function createInMemoryBoardService() {
  const events = createEventBus<EventPayloads<typeof boardEvents>>({
    topics: boardEvents.topics,
  });
  return createBoardService({
    events,
    read: () => ({ notes: [], total: 0 }),
    post: async (input) => ({
      notes: [
        {
          id: '00000000-0000-4000-8000-000000000001',
          body: input.body,
          postedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      total: 1,
    }),
    close: async () => {
      events.clear();
    },
  });
}

function createInMemoryRepositoryService() {
  return implement(repositoryContract, {
    read: () => SAMPLE_REPOSITORY_SNAPSHOT,
    refresh: () => ({
      ...SAMPLE_REPOSITORY_SNAPSHOT,
      cache: {
        ...SAMPLE_REPOSITORY_SNAPSHOT.cache,
        state: 'revalidated' as const,
      },
    }),
  });
}

/**
 * Env-free contract services and tool-surface gate configuration backed by
 * `stitchkit/testing` (`assertToolSurface` / `computeToolSurfaceRatchet`).
 */
export async function createToolSurfaceConfig(): Promise<ToolSurfaceCheckConfig> {
  const services = [
    createSystemService(),
    createInMemoryBoardService(),
    createInMemoryRepositoryService(),
  ];
  const cliConfig = {
    name: appDeclaration.identity.slug,
    version: appVersion,
    services,
    access: { open: 'local-operator' as const },
  };
  return {
    services,
    getReads: {
      registry: {
        reads: ['board.list', 'repository.read', 'system.status'],
        debts: {},
      },
    },
    cliCallable: { config: cliConfig },
    noRefs: true,
    outputJsonSchema: true,
    operationEffects: true,
    transportParity: {
      http: {
        handler: createHandler({ groups: [{ pathPrefix: '/api', services }] }),
        pathPrefix: '/api',
      },
      agent: {
        invoker: createToolInvoker(services, {
          transport: 'AGENT',
          access: { open: 'local-operator' },
          toolSurface: true,
        }),
      },
      cli: {
        invoker: await createCliInvoker(cliConfig),
      },
      cases: [{ service: 'repository', action: 'read', expect: 'ok' }],
    },
    deadReferences: {
      includeDescriptions: true,
    },
    schemaRatchet: {
      baseline: { path: TOOL_SURFACE_BASELINE_PATH },
      updateCommand: 'bun run surface:ratchet',
    },
  };
}
