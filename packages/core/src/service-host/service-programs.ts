/**
 * The names of the processes of a service.
 *
 * The system calls a process by the name of its file, and a program that asks where it is gets the file
 * behind a symbolic link. So the program of a service stands once, and each process starts it by a hard
 * link of its own. The links are made at the installation, because in an archive each becomes a second
 * copy of the program.
 */
import {
  chmod,
  link,
  mkdir,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
} from 'node:fs/promises';
import { basename, join } from 'node:path';
import { errnoOf } from '../internal/errno';
import { isNativeOwnerLossGuardBinary } from '../process/native-guard';
import { statOf } from './file-stat';
import { processNames, type ServiceProcesses } from './process-names';

/** The program of one service under each of its names. */
export interface ServicePrograms {
  readonly directory: string;
  /** The path of the service itself. */
  readonly service: string;
  /** What a role is added to, for `SERVICE_PROGRAMS_VARIABLE`. */
  readonly prefix: string;
  /** Gives the program at `source` its names. `changed` when one of them was another file before. */
  place(source: string): Promise<{ readonly state: 'current' | 'changed' }>;
  /** Whether every name is the program that stands at `source` now. Nothing is changed. */
  areOf(source: string): Promise<boolean>;
  /** The path of every name that stands there. */
  standing(): Promise<string[]>;
  /** Removes every name but these, and the directory when none is left. Default: this version's. */
  removeOthers(than?: readonly string[]): Promise<void>;
  /** Removes every name. */
  removeAll(): Promise<void>;
}

export function serviceProgramsIn({
  directory,
  invalid,
  assertUsable,
  processes,
}: {
  readonly directory: string;
  /** The refusal of names or of a program that cannot be used. */
  readonly invalid: (message: string, cause?: unknown) => Error;
  /** Throws for a file that must not have other names. */
  readonly assertUsable?: (file: string) => void;
  readonly processes: ServiceProcesses;
}): ServicePrograms {
  const { product } = processes;
  const { service, names } = processNames(processes, invalid);

  /** The files of the directory; it holds nothing else of ours. */
  async function files(): Promise<string[]> {
    const entries = await readdir(directory, { withFileTypes: true }).catch(
      (error: unknown) => {
        if (errnoOf(error) === 'ENOENT') return [];
        throw error;
      },
    );
    return entries
      .filter((entry) => entry.isFile())
      .map(({ name }) => join(directory, name));
  }
  async function removeOthers(than: readonly string[]): Promise<void> {
    for (const path of await files()) if (!than.includes(path)) await rm(path);
    await rmdir(directory).catch((error: unknown) => {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(errnoOf(error) ?? '')) throw error;
    });
  }

  return {
    directory,
    service: join(directory, service),
    prefix: join(directory, product),

    async areOf(source) {
      const program = await stat(source).catch((error: unknown) => {
        if (errnoOf(error) === 'ENOENT') return undefined;
        throw error;
      });
      const guardName = `${product}-guard`;
      const siblingGuard = `${source}-guard`;
      const guardSource = isNativeOwnerLossGuardBinary(siblingGuard)
        ? await stat(siblingGuard).catch(() => undefined)
        : undefined;
      for (const name of names) {
        const expected = name === guardName && guardSource ? guardSource : program;
        const there = await statOf(join(directory, name));
        if (!expected || there?.ino !== expected.ino || there.dev !== expected.dev)
          return false;
      }
      return true;
    },

    async place(source) {
      // A link to a symbolic link would have its name and not the program.
      const file = await realpath(source);
      assertUsable?.(file);
      const { dev, ino } = await stat(file);
      const guardName = `${product}-guard`;
      const siblingGuard = `${file}-guard`;
      const guardFile = isNativeOwnerLossGuardBinary(siblingGuard)
        ? await realpath(siblingGuard).catch(() => undefined)
        : undefined;
      const guardStat = guardFile
        ? await stat(guardFile).catch(() => undefined)
        : undefined;
      await mkdir(directory, { recursive: true });
      // Whatever the umask was: the account of the service has to reach it, and nobody else change it.
      await chmod(directory, 0o755);
      let state: 'current' | 'changed' = 'current';
      for (const name of names) {
        const targetFile =
          name === guardName && guardFile && guardStat ? guardFile : file;
        const targetDev = name === guardName && guardStat ? guardStat.dev : dev;
        const targetIno = name === guardName && guardStat ? guardStat.ino : ino;
        const path = join(directory, name);
        const there = await statOf(path);
        if (there?.dev === targetDev && there.ino === targetIno) continue;
        const fresh = join(directory, `.${name}.new`);
        await rm(fresh, { force: true });
        await link(targetFile, fresh).catch((cause: unknown) => {
          if (errnoOf(cause) !== 'EXDEV') throw cause;
          throw invalid(
            `${targetFile} is on another volume than ${directory}, so it cannot be started as ${name}`,
            cause,
          );
        });
        await rename(fresh, path);
        state = 'changed';
      }
      return { state };
    },

    // What starts with a dot is on its way in or kept for the way back.
    standing: async () =>
      (await files()).filter((path) => !basename(path).startsWith('.')),
    removeOthers: (than = [...names].map((name) => join(directory, name))) =>
      removeOthers(than),
    removeAll: () => removeOthers([]),
  };
}
