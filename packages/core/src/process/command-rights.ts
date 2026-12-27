/** Decides how a command starts that must not have what macOS allowed the service. */
import { accessSync, constants } from 'node:fs';
import { resolve } from 'node:path';
import { bunFfi } from '../internal/bun-ffi';
import { resolveExecutable } from './become-command';
import { NativeCommandError } from './contract';
import { ownRightsCommand, servesOwnRights } from './own-rights-args';
import { isBunVirtualEntry, runtimeBunMain } from './package-entry';
import {
  isThisProgram,
  SERVICE_PROGRAMS_VARIABLE,
  selfEntry,
  serviceProgram,
} from './service-helper';

/** Whether a command has rights of its own (`own`) or, as every process does, those of its parent. */
export type CommandRights = 'own';

interface RightsCommand {
  readonly executable: string;
  readonly args: readonly string[];
  readonly rights?: CommandRights | undefined;
  readonly cwd?: string | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
}

/** What this process is, as far as its rights go. */
export interface RightsHost {
  readonly platform: NodeJS.Platform;
  readonly main: string | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Whether its bootstrap ran, which is what gives the rights up. */
  readonly served: boolean;
}

const thisProcess = (): RightsHost => ({
  platform: process.platform,
  main: runtimeBunMain(),
  env: process.env,
  served: servesOwnRights(),
});

const unavailable = (message: string, cause?: unknown) =>
  new NativeCommandError('COMMAND_UNAVAILABLE', message, { cause });

/**
 * Whether this process may have rights to give up. The launcher of a released service starts a compiled
 * program only, and that one never asks its environment: whoever writes a launchd job chooses it. Sources
 * have them only as the service of a checkout, started with `processes`, and in a terminal such a start would take the permissions
 * of the terminal away from the command.
 */
function mayHaveServiceRights({ platform, main, env }: RightsHost): boolean {
  if (platform !== 'darwin') return false;
  return isBunVirtualEntry(main) || Boolean(env[SERVICE_PROGRAMS_VARIABLE]);
}

/** The process between would say it only in its output, with an exit code the command may have too. */
function assertStarts({ executable, cwd, env }: RightsCommand): void {
  try {
    const path = resolveExecutable(executable, env.PATH);
    accessSync(resolve(cwd ?? '.', path), constants.X_OK);
  } catch (cause) {
    throw unavailable('Command could not start', cause);
  }
}

/** The executable and arguments of `command`: through this same program where it has rights to lose. */
export function commandWithRights(
  command: RightsCommand,
  host = thisProcess(),
): { executable: string; args: string[] } {
  const { executable, args, rights } = command;
  if (rights !== 'own' || !mayHaveServiceRights(host))
    return { executable, args: [...args] };
  if (!host.served)
    throw unavailable(
      "rights: 'own' needs bootstrapPackageProcess() of stitchkit/process/bootstrap at the start of the program",
    );
  if (!bunFfi()) throw unavailable("rights: 'own' needs a service that runs in Bun");
  assertStarts(command);
  // A helper goes through its own name, so nothing else is ever seen in a list of processes.
  const program = isThisProgram(executable) ? executable : serviceProgram('service');
  const [through, ...rest] = ownRightsCommand(selfEntry(host.main), program, [
    executable,
    ...args,
  ]);
  return { executable: through, args: rest };
}
