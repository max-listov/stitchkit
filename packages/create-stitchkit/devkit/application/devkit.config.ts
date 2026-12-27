import { bunApi, defineApp, nextApp, prisma, sqlite } from 'stitchdevkit/app';
import { appDeclaration } from './packages/config/src/declaration';
import { terminationBudgetMs } from './packages/config/src/shutdown';

// Every role gets the time its own shutdown is declared to need.
const stopMs = Math.max(...appDeclaration.roles.map(terminationBudgetMs));
const hasSqlite = appDeclaration.env.variables.some(
  (entry) => entry.name === 'DATABASE_PATH',
);
const migrate = appDeclaration.release.migrations
  ? prisma({
      dir: 'packages/db',
      schema: 'packages/db/schema.prisma',
      config: 'packages/db/prisma.config.ts',
    })
  : hasSqlite
    ? sqlite()
    : undefined;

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
  // The tables of SQLite are made by the API role when it starts.
  ...(migrate && { migrate }),
  gates: {
    lifecycle: 'lint',
  },
});
