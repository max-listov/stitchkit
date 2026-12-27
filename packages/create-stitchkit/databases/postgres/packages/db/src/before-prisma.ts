import { env } from '@app/config';
import { assertServerReady, DatabaseNotReady } from './ready';

/** Runs before a `db:*` command, so a server that is not there is one sentence. */
try {
  await assertServerReady(env.DATABASE_URL);
} catch (error) {
  console.error(error instanceof DatabaseNotReady ? error.message : error);
  process.exit(1);
}
