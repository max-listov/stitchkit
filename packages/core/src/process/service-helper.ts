import { statSync } from 'node:fs';
import { isBunVirtualEntry, packageSelfCommand, runtimeBunMain } from './package-entry';

/**
 * Where a service finds itself under the names of its helpers: the path of each without `-<role>`.
 * `createMacosService` with `processes` sets it.
 */
export const SERVICE_PROGRAMS_VARIABLE = 'STITCHKIT_SERVICE_PROGRAMS';

/**
 * This same program under the name of a role, or `execPath` where it has none. The file is compared
 * and not only the name: a command the service starts inherits the variable and is another program.
 */
export function serviceProgram(role: string, execPath = process.execPath): string {
  const programs = process.env[SERVICE_PROGRAMS_VARIABLE];
  if (!programs) return execPath;
  const named = `${programs}-${role}`;
  return isThisProgram(named, execPath) ? named : execPath;
}

/** Whether `path` is the file of this program, whatever it is called there. */
export function isThisProgram(path: string, execPath = process.execPath): boolean {
  const there = statSync(path, { throwIfNoEntry: false });
  const own = statSync(execPath, { throwIfNoEntry: false });
  return (
    there !== undefined &&
    own !== undefined &&
    there.dev === own.dev &&
    there.ino === own.ino
  );
}

export function selfEntry(main = runtimeBunMain()): string {
  const entry = isBunVirtualEntry(main) ? main : process.argv[1];
  if (entry === undefined)
    throw new Error('serviceHelper: this process was not started from a program file');
  return entry;
}

/**
 * How a service starts itself again as one of its helpers. Under `createMacosService` the process is
 * then called `<product>-<role>`; elsewhere, as in a checkout or on Linux, the same program starts
 * under the name it has.
 *
 * ```ts
 * await runNativeCommand({ ...serviceHelper('watcher', ['watch', camera]), ownerLoss: 'terminate' });
 * ```
 *
 * macOS gives every process below the launcher the rights of the service. A helper that runs somebody
 * else's code is started with `rights: 'own'` of the command, like any other program of somebody else.
 */
export function serviceHelper(
  role: string,
  args: readonly string[] = [],
): { executable: string; args: string[] } {
  const [executable, ...rest] = packageSelfCommand(
    selfEntry(),
    args,
    serviceProgram(role),
  );
  return { executable, args: rest };
}
