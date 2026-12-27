import { loadServerEnv } from '@app/config/load';
import { defineConfig } from 'prisma/config';

// `prisma generate` emits the TypeScript client from `schema.prisma` alone;
// it touches no database, so release gates run it with `.env` absent.
const generating = process.argv.includes('generate');

export default defineConfig({
  schema: 'schema.prisma',
  migrations: { path: 'migrations' },
  ...(generating ? {} : { datasource: { url: loadServerEnv().DATABASE_URL } }),
});
