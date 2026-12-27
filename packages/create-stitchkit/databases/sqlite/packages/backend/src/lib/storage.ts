import type { CleanupStep } from '../cleanup';
import { closeDatabase, database } from './db';

/** Opened before the role answers, so a database it cannot use is said at once; closed last. */
export async function openStorage(): Promise<CleanupStep[]> {
  database();
  return [{ name: 'database', close: async () => closeDatabase() }];
}
