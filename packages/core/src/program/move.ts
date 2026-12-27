import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, type Stats } from 'node:fs';
import {
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  rmdir,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { writeFileAtomic } from '../internal/atomic-file';
import { errnoOf } from '../internal/errno';
import { messageOf } from '../internal/error-message';
import { safeJsonParse } from '../internal/safe-json';
import { withExclusiveLock } from '../internal/with-exclusive-lock';
import { makeProgramFolder, type ProgramFolders } from './folders';

const DAY_MS = 86_400_000;
const DEFAULT_KEEP_DAYS = 30;

/** One older place and the new one. */
export interface ProgramFolderMove {
  /** Absolute path of the file or the folder the program used before. */
  readonly from: string;
  /** Its new place, inside a folder of the program. What a folder holds is moved into it. */
  readonly to: string;
}

/** What is moved, and how long the old files are kept. */
export interface MoveProgramFoldersOptions {
  readonly folders: ProgramFolders;
  readonly moves: readonly ProgramFolderMove[];
  /** How long the files of before are kept in the state folder. Default: 30 days. */
  readonly keepDays?: number;
}

/** What a call moved and what it deleted. */
export interface MovedProgramFolders {
  /** What was moved now, with the place where the files of before are kept until `removeAfter`. */
  readonly moved: readonly (ProgramFolderMove & {
    readonly kept: string;
    readonly removeAfter: string;
  })[];
  /** Kept files whose time was over, deleted now. */
  readonly removed: readonly string[];
}

const KeptSchema = z.object({
  from: z.string(),
  to: z.string(),
  removeAfter: z.string(),
});

async function statOf(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if (errnoOf(error) === 'ENOENT' || errnoOf(error) === 'ENOTDIR') return undefined;
    throw error;
  }
}

/** Sockets and pipes belong to a process that made them and are made again; they are not files. */
const isKept = (info: Stats) =>
  info.isFile() || info.isDirectory() || info.isSymbolicLink();

async function digestOf(path: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
}

/** Everything under a path, a line each, so two trees with the same lines hold the same. */
async function contentOf(path: string, name = ''): Promise<string[]> {
  const info = await lstat(path);
  const mode = (info.mode & 0o777).toString(8);
  if (info.isSymbolicLink()) return [`${name} link ${await readlink(path)}`];
  if (info.isFile()) return [`${name} file ${mode} ${await digestOf(path)}`];
  if (!info.isDirectory()) return [];
  const lines = [`${name} folder ${mode}`];
  for (const child of (await readdir(path)).sort())
    lines.push(...(await contentOf(join(path, child), `${name}/${child}`)));
  return lines;
}

const sameContent = async (a: string, b: string) =>
  (await contentOf(a)).join('\n') === (await contentOf(b)).join('\n');

/** A copy that is there whole or not at all; the source must not change while it is made. */
async function copyWhole(from: string, to: string): Promise<void> {
  const staged = join(dirname(to), `.moving-${randomUUID()}`);
  try {
    await cp(from, staged, {
      recursive: true,
      preserveTimestamps: true,
      verbatimSymlinks: true,
      errorOnExist: true,
      filter: async (source) => isKept(await lstat(source)),
    });
    if (!(await sameContent(from, staged)))
      throw new Error(
        `${from} changed while it was copied: stop the program that writes to it`,
      );
    await rename(staged, to);
  } finally {
    await rm(staged, { recursive: true, force: true });
  }
}

interface Entry {
  readonly from: string;
  readonly to: string;
  /** An interrupted move left the same files in the new place. */
  readonly there: boolean;
}

/** What has to be copied for one move. Files in both places that differ are for a person to look at. */
async function entriesOf({ from, to }: ProgramFolderMove, info: Stats): Promise<Entry[]> {
  const pairs = info.isDirectory()
    ? (await readdir(from))
        .sort()
        .map((name) => ({ from: join(from, name), to: join(to, name) }))
    : [{ from, to }];
  const entries: Entry[] = [];
  for (const pair of pairs) {
    if (!isKept(await lstat(pair.from))) continue;
    const there = (await statOf(pair.to)) !== undefined;
    if (there && !(await sameContent(pair.from, pair.to)))
      throw new Error(
        `[stitchkit] ${pair.from} and ${pair.to} both exist and differ: keep the right one and move the other away`,
      );
    entries.push({ ...pair, there });
  }
  return entries;
}

/** Puts the files of before aside. They may stand on another disk than the state. */
async function putAside(from: string, kept: string): Promise<void> {
  try {
    await rename(from, kept);
  } catch (error) {
    if (errnoOf(error) !== 'EXDEV') throw error;
    await copyWhole(from, kept);
    await rm(from, { recursive: true, force: true });
  }
}

async function removeExpired(shelf: string, now: number): Promise<string[]> {
  const removed: string[] = [];
  for (const name of (await statOf(shelf)) ? await readdir(shelf) : []) {
    const path = join(shelf, name);
    const record = KeptSchema.safeParse(
      await readFile(join(path, 'moved.json'), 'utf8')
        .then(safeJsonParse)
        .catch(() => undefined),
    );
    // Without its record nobody can say what the files are, so they stay.
    if (!record.success || Date.parse(record.data.removeAfter) > now) continue;
    await rm(path, { recursive: true, force: true });
    removed.push(path);
  }
  return removed;
}

function assertInside(folders: ProgramFolders, move: ProgramFolderMove): void {
  const own = [
    folders.config,
    folders.data,
    folders.state,
    folders.cache,
    folders.libexec,
  ];
  const within = (path: string, folder: string) =>
    path === folder || path.startsWith(`${folder}/`);
  if (resolve(move.from) !== move.from || resolve(move.to) !== move.to)
    throw new TypeError(
      `[stitchkit] a move takes absolute paths: ${move.from} → ${move.to}`,
    );
  if (!own.some((folder) => within(move.to, folder)))
    throw new TypeError(`[stitchkit] ${move.to} is not in a folder of ${folders.name}`);
  if (within(move.to, move.from) || within(move.from, move.to))
    throw new TypeError(`[stitchkit] ${move.from} and ${move.to} stand one in the other`);
}

/**
 * Moves the files of a program from the places it used before into its folders, once. Every file is
 * copied and compared before the old place is given up; a failure leaves the old place as it was and
 * takes the copies back. The files of before are then kept for `keepDays`, and a later call deletes
 * them. Stop the program that writes to the files first; a call with nothing to move does nothing.
 */
export async function moveProgramFolders(
  options: MoveProgramFoldersOptions,
): Promise<MovedProgramFolders> {
  const { folders, moves, keepDays = DEFAULT_KEEP_DAYS } = options;
  for (const move of moves) assertInside(folders, move);
  makeProgramFolder(folders, folders.state);
  return withExclusiveLock(join(folders.state, 'move.lock'), async () => {
    const shelf = join(folders.state, 'moved');
    const removed = await removeExpired(shelf, Date.now());
    const found: { move: ProgramFolderMove; entries: Entry[] }[] = [];
    for (const move of moves) {
      const info = await statOf(move.from);
      if (info !== undefined) found.push({ move, entries: await entriesOf(move, info) });
    }
    const placed: string[] = [];
    try {
      for (const { from, to, there } of found.flatMap(({ entries }) => entries)) {
        if (there) continue;
        makeProgramFolder(folders, dirname(to));
        await copyWhole(from, to);
        placed.push(to);
      }
    } catch (error) {
      for (const path of placed) await rm(path, { recursive: true, force: true });
      throw new Error(`[stitchkit] nothing was moved: ${messageOf(error)}`, {
        cause: error,
      });
    }
    const removeAfter = new Date(Date.now() + keepDays * DAY_MS).toISOString();
    const moved: MovedProgramFolders['moved'][number][] = [];
    for (const { move } of found) {
      const place = join(
        shelf,
        `${removeAfter.slice(0, 10)}-${randomUUID().slice(0, 8)}`,
      );
      makeProgramFolder(folders, shelf);
      await mkdir(place, { mode: 0o700 });
      await writeFileAtomic(
        join(place, 'moved.json'),
        JSON.stringify({ ...move, removeAfter }),
      );
      const kept = join(place, 'files');
      try {
        await putAside(move.from, kept);
      } catch (error) {
        await rm(join(place, 'moved.json'), { force: true });
        await rmdir(place).catch(() => undefined);
        throw error;
      }
      moved.push({ ...move, kept, removeAfter });
    }
    return { moved, removed };
  });
}
