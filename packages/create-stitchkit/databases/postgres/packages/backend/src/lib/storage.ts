import { env } from '@app/config';
import { assertDatabaseReady, DatabaseNotReady } from '@app/db/ready';
import type { CleanupStep } from '../cleanup';
import { prisma } from './db';

/** Asked before the role answers, so a database it cannot use is said at once; closed last. */
export async function openStorage(): Promise<CleanupStep[]> {
  try {
    await assertDatabaseReady(env.DATABASE_URL);
  } catch (error) {
    if (!(error instanceof DatabaseNotReady)) throw error;
    console.error(error.message);
    process.exit(1);
  }
  return [{ name: 'database', close: () => prisma.$disconnect() }];
}
