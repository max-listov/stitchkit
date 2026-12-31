/** Puts a program in its place in one step, so that a process of the previous one goes on with it. */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, constants, copyFile, mkdir, rename, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { statOf } from './file-stat';
import { carryGuard } from './program-guard';

/** What an installation of a program did. */
export interface InstalledProgram {
  /** `current`: this very build was already there and nothing was touched. */
  readonly state: 'installed' | 'updated' | 'current';
  readonly path: string;
}

/** Copies `source` beside `path`, and gives the copy that place unless it already stands there. */
export async function placeProgram({
  assertGuard,
  isCurrent,
  path,
  source,
}: {
  /** Looks at the copy; what it throws leaves everything as it was. */
  readonly isCurrent: (copy: string) => Promise<boolean>;
  /** Looks at the guard beside `source` before it is taken along; throws for one of somebody else. */
  readonly assertGuard?: (guard: string) => Promise<void>;
  readonly path: string;
  readonly source: string;
}): Promise<InstalledProgram> {
  const hadProgram = (await statOf(path)) !== undefined;
  await mkdir(dirname(path), { recursive: true });
  const fresh = join(dirname(path), `.${basename(path)}.new`);
  try {
    await rm(fresh, { force: true });
    // A clone where the file system can make one: the program does not take its room twice.
    await copyFile(source, fresh, constants.COPYFILE_FICLONE);
    const isSame = await isCurrent(fresh);
    // Before the program: a new one never starts a command by the guard of the one before.
    const hasNewGuard = await carryGuard(source, path, assertGuard);
    if (isSame) return { state: hasNewGuard ? 'updated' : 'current', path };
    await chmod(fresh, 0o755);
    await rename(fresh, path);
    return { state: hadProgram ? 'updated' : 'installed', path };
  } finally {
    await rm(fresh, { force: true });
  }
}

/** Options for {@link installProgram}. */
export interface InstallProgramOptions {
  /** Absolute path of the program. */
  readonly source: string;
  /** Absolute path it is started from. */
  readonly path: string;
}

async function digestOf(path: string): Promise<string | undefined> {
  if (!(await statOf(path))?.isFile()) return undefined;
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
}

/**
 * Installs or updates a program that nobody signed, on Linux or as a trial build on a Mac. It takes the
 * place in one step, and a process that runs the previous build goes on with it. Whether the bytes are
 * the right ones is asked before, for example with `verifyArtifact`; a signed program of a Mac goes
 * through `installMacosProgram`, which checks the signature.
 */
export async function installProgram({
  source,
  path,
}: InstallProgramOptions): Promise<InstalledProgram> {
  for (const [what, place] of Object.entries({ source, path }))
    if (!isAbsolute(place))
      throw new TypeError(
        `installProgram: ${what} must be an absolute path, got ${place}`,
      );
  return placeProgram({
    ...{ source, path },
    isCurrent: async (copy) => (await digestOf(copy)) === (await digestOf(path)),
  });
}
