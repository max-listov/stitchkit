/**
 * The compiler of a program. Its types are those of Bun, so no published declaration may reach this
 * file: a Node project without the types of Bun would not typecheck.
 */

import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { buildApart } from './bun-build-apart';
import { correctedStarts, folderOf, threadsOf } from './bun-program-threads';

/** What of the code gets smaller. */
export interface ProgramMinify {
  readonly whitespace?: boolean;
  readonly syntax?: boolean;
  readonly identifiers?: boolean;
}

/** What one file is made of. */
export interface ProgramParts {
  readonly entry: string;
  readonly outfile: string;
  readonly target: Bun.Build.CompileTarget | undefined;
  readonly define: Readonly<Record<string, string>>;
  readonly external: readonly string[];
  readonly minify: boolean | ProgramMinify;
  readonly bytecode: boolean;
  readonly splitting: boolean;
  readonly plugins: readonly Bun.BunPlugin[];
  /** Absolute paths of what is put into the program under its own name, unread. */
  readonly assets: readonly string[];
  /** Stops the build. */
  readonly signal: AbortSignal | undefined;
}

/** One file from a program, and what is wrong with it when there is none. */
export type ProgramCompiler = (program: ProgramParts) => Promise<{
  readonly problems: string | undefined;
  /** Absolute paths of the files it read. */
  readonly inputs: readonly string[];
}>;

function safeRealpath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return resolve(target);
  }
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function isSameOrInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** Every `node_modules` from here upwards, the nearest first. */
function* nodeModulesAbove(startDir: string, stopAt: string): Generator<string> {
  let current = startDir;
  while (true) {
    const parent = dirname(current);
    if (parent === current || current === stopAt) return;
    const candidate = join(current, 'node_modules');
    // One that is a link leads out of the project, and the program would name the way back.
    if (lstatSync(candidate, { throwIfNoEntry: false })?.isDirectory()) yield candidate;
    current = parent;
  }
}

/**
 * Create a short-lived build working directory that keeps Bun's intermediate `.<hash>.bun-build`
 * file out of the caller's repository root while staying inside the project tree so relative
 * module paths recorded by `Bun.build({ compile })` never climb above the project and embed the
 * operator's home directory into the compiled binary.
 *
 * `.cache` belongs to whoever built first, and that may be another user. The folder of the source is
 * the last place in the project: whoever reads the tree during a build would find a folder there
 * that is gone a moment later.
 */
async function createBuildScratchDir(entry: string, callerCwd: string): Promise<string> {
  const entryDir = safeRealpath(dirname(resolve(entry)));
  const cwdDir = safeRealpath(callerCwd);
  const homeDir = safeRealpath(homedir());
  const tempDir = safeRealpath(tmpdir());

  const packages = new Set([
    ...nodeModulesAbove(entryDir, homeDir),
    ...nodeModulesAbove(cwdDir, homeDir),
  ]);
  for (const nodeModules of packages) {
    const cacheDir = join(nodeModules, '.cache');
    try {
      await mkdir(cacheDir, { recursive: true });
      return await mkdtemp(join(cacheDir, 'stitchkit-bun-build-'));
    } catch {
      // `.cache` is not ours to write in, but the folder around it may be.
    }
    try {
      return await mkdtemp(join(nodeModules, '.stitchkit-bun-build-'));
    } catch {
      // The next one up may be writable.
    }
  }

  if (isInside(cwdDir, entryDir) || !isSameOrInside(tempDir, entryDir)) {
    try {
      return await mkdtemp(join(entryDir, '.stitchkit-bun-build-'));
    } catch {
      // Fall through when the entry directory is not writable.
    }
  }

  return await mkdtemp(join(tmpdir(), 'stitchkit-bun-build-'));
}

/** Gives `work` a directory for a build of `entry`, and removes it afterwards. */
export async function withBuildDirectory<T>(
  entry: string,
  work: (directory: string) => Promise<T>,
): Promise<T> {
  // Bun names what it read from where it runs, and there every link is followed.
  const directory = realpathSync(await createBuildScratchDir(entry, process.cwd()));
  try {
    return await work(directory);
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}

type Bundled = Awaited<ReturnType<ProgramCompiler>>;

/** `threads` are the files that run as threads of the program. */
async function compileOnce(
  {
    entry,
    outfile,
    target,
    define,
    external,
    plugins,
    assets,
    signal,
    ...how
  }: ProgramParts,
  { from, threads, files }: { from: string; threads: string[]; files: readonly string[] },
): Promise<Bundled> {
  const entrypoints = threads.length > 0 ? [realpathSync(entry), ...threads] : [entry];
  const corrected = correctedStarts(files, folderOf(entrypoints));
  const missed = new Set(corrected.keys());
  const config: Bun.BuildConfig = {
    entrypoints,
    target: 'bun',
    // Bytecode alone would mean CommonJS, which has no `await` at the top.
    format: 'esm',
    ...how,
    define: { ...define },
    external: [...external],
    plugins: [
      ...plugins,
      ...(corrected.size > 0 ? [startsThreads(corrected, missed)] : []),
    ],
    compile: {
      outfile,
      ...(target && { target }),
      assets: [...assets],
      autoloadBunfig: false,
      autoloadDotenv: false,
      autoloadTsconfig: false,
      autoloadPackageJson: false,
    },
    metafile: true,
    throw: false,
  };
  const { success, logs, metafile } = await buildApart(config, { cwd: from, signal });
  const [other] = missed;
  return {
    problems: !success
      ? logs.join('\n')
      : other &&
        `a plugin makes the code of ${other}, which starts a thread, so the program would not find it. Start the thread from a file that no plugin makes`,
    // Bun writes them from the folder it runs in. What a plugin made itself is `namespace:name`, no file.
    inputs: Object.keys(metafile?.inputs ?? {})
      .map((input) => resolve(from, input))
      .filter((input) => existsSync(input)),
  };
}

/** Goes last, so what stays in `missed` was made by a plugin of the program. */
function startsThreads(
  corrected: ReadonlyMap<string, string>,
  missed: Set<string>,
): Bun.BunPlugin {
  return {
    name: 'stitchkit-threads',
    setup(build) {
      build.onLoad({ filter: /\.[cm]?[jt]sx?$/ }, ({ path, loader }) => {
        const contents = corrected.get(path);
        if (contents === undefined) return undefined;
        missed.delete(path);
        return { contents, loader };
      });
    },
  };
}

/** `Bun.build` and not its command line, which takes no plugin. `undefined` off Bun. */
export const compileWithBun: ProgramCompiler | undefined =
  typeof Bun === 'undefined'
    ? undefined
    : async (program) =>
        withBuildDirectory(program.entry, async (from) => {
          let threads: string[] = [];
          let built = await compileOnce(program, { from, threads, files: [] });
          // A thread may start another one, which only the build with the first one shows.
          while (built.problems === undefined) {
            const found = threadsOf(built.inputs);
            if (found.every((thread) => threads.includes(thread))) break;
            threads = found;
            built = await compileOnce(program, {
              from,
              threads,
              files: [...built.inputs, ...found],
            });
          }
          return built;
        });
