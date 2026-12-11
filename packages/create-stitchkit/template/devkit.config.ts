import { bunApi, defineApp, nextApp, prisma } from 'stitchdevkit/app';
import declaration from './project.json' with { type: 'json' };

export default defineApp({
  id: declaration.identity.slug,
  roles: {
    api: bunApi({
      dir: 'packages/backend',
      health: { path: '/health', json: { status: 'ok' } },
      stopMs: 30_000,
    }),
    web: nextApp({
      dir: 'packages/frontend',
      stopMs: 30_000,
    }),
  },
  migrate: prisma({
    dir: 'packages/db',
    schema: 'packages/db/schema.prisma',
    config: 'packages/db/prisma.config.ts',
  }),
  gates: {
    lifecycle: 'lint',
  },
});
