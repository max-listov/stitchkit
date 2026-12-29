/** The key of a program that calls a local service: which file it lies in, and how it gets there. */
import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { RegularFileError, readRegularFile } from '../files/regular-file';
import { writeFileAtomic } from '../internal/atomic-file';
import { errnoOf } from '../internal/errno';
import { withExclusiveLock } from '../internal/with-exclusive-lock';

const OTHERS = 0o077;
const MAX_KEY_BYTES = 1_024;
/** A name that is a file name as it stands. */
const PLAIN_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const MAX_READABLE = 40;

/**
 * The file of a program's key in `directory`, for any name the owner can read: `wall-panel` gives
 * `wall-panel.key`, and every other name a readable part with a mark of the whole. Names that differ
 * only in case are one program, as they would be one file on a Mac.
 */
export function programKeyPath(directory: string, name: string): string {
  const plain = name.trim().normalize('NFC').toLowerCase();
  if (PLAIN_NAME.test(plain)) return join(directory, `${plain}.key`);
  const readable = plain
    .replace(/[^a-z0-9]+/gu, '-')
    .slice(0, MAX_READABLE)
    .replace(/^-+|-+$/gu, '');
  const mark = createHash('sha256').update(plain).digest('hex').slice(0, 12);
  return join(directory, `${readable || 'program'}.${mark}.key`);
}

/** The program's key as the file has it, or `undefined` without a file. */
async function readKey(path: string): Promise<string | undefined> {
  let bytes: Uint8Array;
  try {
    bytes = await readRegularFile(path, {
      limit: MAX_KEY_BYTES,
      noFollow: true,
      accept: ({ mode }) => (Number(mode) & OTHERS) === 0,
    });
  } catch (cause) {
    if (errnoOf(cause) === 'ENOENT') return undefined;
    if (!(cause instanceof RegularFileError) || cause.reason !== 'rejected') throw cause;
    throw new Error(
      `[stitchkit] connectLocalService: others may read the key in ${path}. Run chmod 600 on it, or remove it to get a new key.`,
      { cause },
    );
  }
  return new TextDecoder().decode(bytes).trim() || undefined;
}

/** Where a program's key comes from; one that was given to it cannot be renewed. */
export interface KeyHolder {
  current(): Promise<string | null>;
  /** Another key than the one the service refused. */
  renew?(refused: string | null): Promise<string>;
}

/** A key the program got for itself and keeps in a file. */
export function keyInFile(options: {
  keyPath: string;
  lockTimeoutMs: number;
  register: () => Promise<string>;
}): KeyHolder {
  const { keyPath, register } = options;
  let renewing: Promise<string> | undefined;

  /** A key other than `refused`: from the file when another process has renewed it, or a new one. */
  function renew(refused: string | null): Promise<string> {
    renewing ??= (async () => {
      await mkdir(dirname(keyPath), { recursive: true, mode: 0o700 });
      // Two processes of one program share the file and must not become two clients.
      return withExclusiveLock(
        `${keyPath}.lock`,
        async () => {
          const standing = await readKey(keyPath);
          if (standing !== undefined && standing !== refused) return standing;
          const issued = await register();
          await writeFileAtomic(keyPath, `${issued}\n`, { mode: 0o600 });
          return issued;
        },
        { timeoutMs: options.lockTimeoutMs },
      );
    })().finally(() => {
      renewing = undefined;
    });
    return renewing;
  }
  return { renew, current: async () => (await readKey(keyPath)) ?? renew(null) };
}
