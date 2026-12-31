/** What the Swift compiler keeps from one build to the next, so that it compiles only what changed. */
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { availableParallelism, loadavg } from 'node:os';
import { basename, join } from 'node:path';
import { z } from 'zod';
import { errnoOf } from '../../internal/errno';
import { attemptExclusiveLock } from '../../internal/exclusive-lock';
import { computeSha256Hex } from '../artifact-manifest';

/** More processes than this compile the same declarations again and again. */
const MOST_JOBS = 8;
const FEWEST_JOBS = 2;
/** A build that does not wait for its turn in a queue takes no more than this. */
export const SMALL_JOBS = 4;
/** So many changed files are compiled at once, without a place in the queue. */
const FEW_FILES = 8;

/** How many files are compiled at once: what this machine has free, within reason. */
export function compilerJobs(most = MOST_JOBS): number {
  const free = Math.floor(availableParallelism() - (loadavg()[0] ?? 0));
  return Math.min(most, Math.max(FEWEST_JOBS, free));
}

/** With a place in the queue of this machine the processors are there, whatever the load says. */
export const queuedCompilerJobs = () => Math.min(MOST_JOBS, availableParallelism());

/** Writes a file only when it changed, because the compiler goes by the time of a file. */
export async function writeChanged(path: string, text: string): Promise<void> {
  const standing = await readFile(path, 'utf8').catch((error: unknown) => {
    if (errnoOf(error) === 'ENOENT') return undefined;
    throw error;
  });
  if (standing !== text) await writeFile(path, text);
}

/** Makes a directory hold exactly these files. */
export async function writeFilesChanged(
  directory: string,
  files: Readonly<Record<string, string>>,
): Promise<string[]> {
  await mkdir(directory, { recursive: true });
  for (const name of await readdir(directory))
    if (!(name in files)) await rm(join(directory, name), { recursive: true });
  const paths: string[] = [];
  for (const [name, text] of Object.entries(files)) {
    const path = join(directory, name);
    await writeChanged(path, text);
    paths.push(path);
  }
  return paths;
}

/** Where the compiler writes what it knows of the types it was asked about, for each source. */
export const constantsOf = (directory: string, source: string) =>
  join(directory, 'objects', `${basename(source)}.constants.json`);

/**
 * Tells the compiler where it keeps what it made of each file. A program is linked from the files of
 * this list only, so one that was removed or renamed leaves nothing behind.
 */
export async function keepObjects(
  directory: string,
  sources: readonly string[],
): Promise<string[]> {
  const objects = join(directory, 'objects');
  await mkdir(objects, { recursive: true });
  const map: Record<string, Record<string, string>> = {
    '': { 'swift-dependencies': join(objects, 'module.swiftdeps') },
  };
  for (const path of sources)
    map[path] = {
      object: join(objects, `${basename(path)}.o`),
      'swift-dependencies': join(objects, `${basename(path)}.swiftdeps`),
      // Written only when the compiler is asked for it.
      'const-values': constantsOf(directory, path),
    };
  const mapPath = join(directory, 'files.json');
  await writeChanged(mapPath, JSON.stringify(map));
  return ['-incremental', '-output-file-map', mapPath];
}

const BuiltSchema = z.object({
  /** The compiler's arguments that are the same for every file. */
  settings: z.string(),
  files: z.record(z.string(), z.string()),
});

/** The files as they are now, to be compared with the ones a program was built from. */
export async function describeBuild(
  settings: readonly string[],
  sources: readonly string[],
): Promise<z.infer<typeof BuiltSchema>> {
  const files = await Promise.all(
    sources.map(async (path) => [path, computeSha256Hex(await readFile(path))] as const),
  );
  return {
    settings: computeSha256Hex(settings.join('\0')),
    files: Object.fromEntries(files),
  };
}

const builtPath = (directory: string) => join(directory, 'built.json');

/** Notes what the program in this directory was built from, once it was. */
export async function noteBuild(directory: string, build: unknown): Promise<void> {
  await writeFile(builtPath(directory), JSON.stringify(build));
}

/** Whether little has to be compiled: the program is there, and few files differ from it. */
export async function isSmallBuild(
  directory: string,
  now: z.infer<typeof BuiltSchema>,
): Promise<boolean> {
  const before = await readFile(builtPath(directory), 'utf8').then(
    (text) => BuiltSchema.safeParse(parsed(text)).data,
    () => undefined,
  );
  if (before?.settings !== now.settings) return false;
  const paths = new Set([...Object.keys(before.files), ...Object.keys(now.files)]);
  const changed = [...paths].filter((path) => before.files[path] !== now.files[path]);
  return changed.length <= FEW_FILES;
}

/**
 * Takes a directory for one build at a time. A second build at the same moment gets a directory of
 * its own and compiles everything.
 */
export async function withCompilerCache<T>(
  input: { readonly directory: string; readonly instead: string },
  build: (directory: string) => Promise<T>,
): Promise<T> {
  await mkdir(input.directory, { recursive: true });
  const attempt = await attemptExclusiveLock(join(input.directory, 'build.lock'), {
    mode: 0o600,
    reclaim: true,
  });
  if (!('held' in attempt)) return build(input.instead);
  try {
    return await build(input.directory);
  } finally {
    await attempt.held.release();
  }
}

/** A note that was cut off while it was written says nothing. */
function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
