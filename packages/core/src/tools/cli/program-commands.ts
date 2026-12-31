/** The commands with which an installed program puts itself in the list of a machine and leaves it. */
import { lstatSync, realpathSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';
import { AppError } from '../../contract/errors';
import { errnoOf } from '../../internal/errno';
import { isBunVirtualEntry } from '../../process/package-entry';
import {
  type ProgramPlace,
  registerProgram,
  unregisterProgram,
} from '../../products/registry';
import { type CliCommandDefinitionWithOutput, defineCliCommand } from './command';
import { partialFiles } from './resumable-download';

/** One description of an installed program, for both commands. */
export interface ProgramCommandsOptions extends ProgramPlace {
  /** What people call it. */
  readonly name: string;
  /** The installed file: `process.execPath` of a compiled program, `null` when it runs from source. */
  readonly program: string | null;
  /** The Unix socket of its service. */
  readonly socket?: string;
  readonly icon?: string;
  /** The bundle identifier of its app on a Mac. */
  readonly app?: string;
  /** The service it works with, by a short name such as `telegram`: a host may know its colour and mark. */
  readonly brand?: string;
  /** The project it belongs to. */
  readonly project?: string;
  /** What it can be asked besides, as words its host knows. */
  readonly tells?: readonly string[];
  /** The descriptor of a service of its own that tells such things. */
  readonly service?: string;
  /** What its socket can do, as words its host knows. */
  readonly capabilities?: readonly string[];
}

const NoInput = z.object({});
const RegisteredSchema = z.object({
  status: z.enum(['registered', 'unchanged', 'not-installed', 'failed']),
  /** Why the list was not changed. */
  reason: z.string().optional(),
});
const UninstalledSchema = z.object({
  /** The files that are gone, the program last. */
  removed: z.array(z.string()),
  /** What stays on the machine: profiles, settings, data. */
  kept: z.array(z.string()),
  /** Why the entry in the list of programs stayed; the program is gone all the same. */
  problem: z.string().optional(),
});

/**
 * `<program> register-program`: puts the program in the list of programs of this machine. An
 * installer starts it (`afterInstall`), so it needs no profile, no server and nobody at the keyboard.
 */
export function defineRegisterCommand({
  directory,
  id,
  name,
  program,
  socket,
  icon,
  app,
  brand,
  project,
  tells,
  service,
  capabilities,
}: ProgramCommandsOptions): CliCommandDefinitionWithOutput<
  typeof NoInput,
  typeof RegisteredSchema
> {
  return defineCliCommand({
    name: 'register-program',
    description: 'Tell this machine that the program is installed. The installer does it',
    input: NoInput,
    output: RegisteredSchema,
    handler: () =>
      program === null
        ? { status: 'not-installed' as const }
        : registerProgram(
            { directory, id },
            {
              name,
              command: [program],
              ...(socket && { socket }),
              ...(icon && { icon }),
              ...(app && { app }),
              ...(brand && { brand }),
              ...(project && { project }),
              ...(tells && { tells }),
              ...(service && { service }),
              ...(capabilities && { capabilities }),
            },
          ),
    // The installer tells a person when the program could not do it.
    exitCode: ({ status }) => (status === 'failed' ? 1 : 0),
  });
}

/** The runtime that runs a source file is not the program, and is never removed as one. */
function isRuntime(program: string): boolean {
  if (isBunVirtualEntry(process.argv[1])) return false;
  return realpathSync(program) === realpathSync(process.execPath);
}

/** What `defineUninstallCommand` takes beside the program itself. */
export interface UninstallCommandOptions extends ProgramCommandsOptions {
  /** The other names of the program: links beside it by name, or by a whole path. */
  readonly links?: readonly string[];
  /** The files of its updates, as `applyCliUpdate` and the program itself were given them. */
  readonly update?: {
    readonly backupPath?: string;
    readonly partialPath?: string;
    /** Where the program remembers when it looked for an update. */
    readonly statePath?: string;
  };
  /** The folders that stay, by their whole paths. */
  readonly keeps?: readonly string[];
}

/** Whether `path` is a link that leads to the program. A file and a link of somebody else are not. */
function leadsTo(path: string, program: string): boolean {
  try {
    return (
      lstatSync(path).isSymbolicLink() && realpathSync(path) === realpathSync(program)
    );
  } catch (error) {
    // Nothing there, or a link to nothing: the program is still in its place, so it is not its link.
    if (errnoOf(error) === 'ENOENT') return false;
    throw error;
  }
}

/** Removes a file and says whether there was one. */
async function removed(path: string): Promise<string[]> {
  try {
    await unlink(path);
    return [path];
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return [];
    throw error;
  }
}

/**
 * `<program> uninstall`: takes the program out of the list and removes its file, its other names and
 * what its updates left. Profiles, settings and data stay, and `keeps` names them to the person.
 */
export function defineUninstallCommand({
  directory,
  id,
  program,
  links = [],
  update = {},
  keeps = [],
}: UninstallCommandOptions): CliCommandDefinitionWithOutput<
  typeof NoInput,
  typeof UninstalledSchema
> {
  return defineCliCommand({
    name: 'uninstall',
    description: 'Remove the program from this machine. Its profiles and settings stay',
    input: NoInput,
    output: UninstalledSchema,
    handler: async () => {
      if (program === null || isRuntime(program))
        throw new AppError('CONFLICT', {
          message:
            'This program runs from its source, so there is no installed file to remove',
        });
      const names = links.map((link) => resolve(dirname(program), link));
      const { backupPath, partialPath, statePath } = update;
      const files = [
        ...names.filter((name) => leadsTo(name, program)),
        backupPath,
        ...(partialPath === undefined ? [] : partialFiles(partialPath)),
        statePath,
        // The last one, so a removal that stopped halfway can be started again.
        program,
      ].filter((path) => path !== undefined);
      const entry = unregisterProgram({ directory, id }, program);
      const gone: string[] = [];
      for (const file of files) gone.push(...(await removed(file)));
      return {
        removed: gone,
        kept: [...keeps],
        ...(entry.status === 'failed' && { problem: entry.reason }),
      };
    },
  });
}
