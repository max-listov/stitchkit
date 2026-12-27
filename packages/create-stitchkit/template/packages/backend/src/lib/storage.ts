import type { CleanupStep } from '../cleanup';

/**
 * What the role opens before it answers and closes last: the database, once there is one
 * (`docs/DATABASE.md`).
 */
export async function openStorage(): Promise<CleanupStep[]> {
  return [];
}
