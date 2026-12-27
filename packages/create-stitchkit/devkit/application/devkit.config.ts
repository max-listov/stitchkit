import { bunApi, defineApp, nextApp, prisma } from 'stitchdevkit/app';
import { appDeclaration } from './packages/config/src/declaration';
import { terminationBudgetMs } from './packages/config/src/shutdown';

// Every role gets the time its own shutdown is declared to need.
const stopMs = Math.max(...appDeclaration.roles.map(terminationBudgetMs));

export default defineApp({
  id: appDeclaration.identity.slug,
  roles: {
    api: bunApi({
      dir: 'packages/backend',
      health: { path: '/health', json: { status: 'ok' } },
      stopMs,
    }),
    web: nextApp({
      dir: 'packages/frontend',
      stopMs,
    }),
  },
  // SQLite brings its own tables up to date when the API role starts.
  ...(appDeclaration.release.migrations && {
    migrate: prisma({
      dir: 'packages/db',
      schema: 'packages/db/schema.prisma',
      config: 'packages/db/prisma.config.ts',
    }),
  }),
  gates: {
    lifecycle: 'lint',
  },
});
