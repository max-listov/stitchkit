/** Looks at a path that may be empty. */
import { lstat } from 'node:fs/promises';
import { errnoOf } from '../internal/errno';

/** What stands at a path; `undefined` when nothing does. */
export async function statOf(path: string) {
  return lstat(path).catch((error: unknown) => {
    if (errnoOf(error) === 'ENOENT') return undefined;
    throw error;
  });
}
