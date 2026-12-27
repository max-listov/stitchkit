/** What belongs to one account alone: directories with keys and sockets, and files with secrets. */
import { chmodSync, lstatSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { errnoOf } from '../internal/errno';
import type { FileStatsView } from '../internal/file-observation';

const PRIVATE_DIRECTORY = 0o700;
const FOR_OTHERS = 0o077;
const WRITABLE_BY_OTHERS = 0o022;

const isOurs = (info: Pick<FileStatsView, 'uid'>) => info.uid === process.getuid?.();

/**
 * Whether a file or a directory belongs to this account and no other account can open it. It is an
 * `accept` for `readRegularFile` and the readers built on it, and answers for any `fs.Stats`.
 */
export function isOwnerOnly(info: Pick<FileStatsView, 'mode' | 'uid'>): boolean {
  return isOurs(info) && (info.mode & FOR_OTHERS) === 0;
}

/** Makes one level, exactly as private under any umask. `false` when something stands there. */
function makeLevel(directory: string): boolean {
  try {
    mkdirSync(directory, { mode: PRIVATE_DIRECTORY });
  } catch (error) {
    if (errnoOf(error) === 'EEXIST') return false;
    throw error;
  }
  chmodSync(directory, PRIVATE_DIRECTORY);
  return true;
}

/** Makes the directory with the levels above it. `false` when it stands there. */
function make(directory: string): boolean {
  try {
    return makeLevel(directory);
  } catch (error) {
    if (errnoOf(error) !== 'ENOENT' || dirname(directory) === directory) throw error;
  }
  make(dirname(directory));
  return makeLevel(directory);
}

/**
 * Gives a directory that only this account can open: mode `0700`, with every level it had to make.
 * The levels that stand already are left as they are. A directory that others could only read is
 * closed to them; one that is a link, belongs to somebody else or could be written to by others is
 * refused, because what lies in it may not be ours.
 */
export function ensurePrivateDirectorySync(directory: string): void {
  const path = resolve(directory);
  if (make(path)) return;
  const info = lstatSync(path);
  if (!info.isDirectory())
    throw new Error(`[stitchkit] ${path} is not a directory, so it cannot be private`);
  if (!isOurs(info))
    throw new Error(
      `[stitchkit] ${path} belongs to another account, so it is not private`,
    );
  if ((info.mode & WRITABLE_BY_OTHERS) !== 0)
    throw new Error(
      `[stitchkit] other accounts can write to ${path}, so what lies in it may not be ours: look at it, then run chmod 700 on it`,
    );
  if ((info.mode & FOR_OTHERS) !== 0) chmodSync(path, PRIVATE_DIRECTORY);
}
