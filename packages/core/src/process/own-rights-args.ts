/** How a helper is told to give up the rights of its service; `own-rights.ts` does it. */
import { carryEnv } from './carried-env';
import { packageSelfCommand } from './package-entry';

/** Marks a start that has to give up the rights of the service and then become its command. */
export const OWN_RIGHTS_FLAG = '--stitchkit-own-rights-v1';

/** Shared by every copy of the package in one program, as each entrypoint may bring its own. */
const SERVED = Symbol.for('stitchkit.ownRightsServed');

/** Says that this program gives up the rights when it is started so. */
export function serveOwnRights(): void {
  Reflect.set(globalThis, SERVED, true);
}

/** Whether it does. One that does not would run its own code with the rights of the service. */
export function servesOwnRights(): boolean {
  return Reflect.get(globalThis, SERVED) === true;
}

/** `program`, which is this one, as a start that becomes `command` without the rights of the service. */
export function ownRightsCommand(
  entry: string,
  program: string,
  command: readonly [string, ...string[]],
): [string, ...string[]] {
  return packageSelfCommand(entry, [OWN_RIGHTS_FLAG, program, ...command], program);
}

/**
 * The environment a command is started with: `env`, or for {@link ownRightsCommand} one that carries it,
 * as that start is this program with the rights of the service.
 */
export function commandEnv<Env extends NodeJS.ProcessEnv>(
  args: readonly string[],
  env: Env,
): Env | Record<string, string> {
  // Before the flag stands the file of a program that is not compiled.
  const at = args.indexOf(OWN_RIGHTS_FLAG);
  if (at !== 0 && at !== 1) return env;
  return carryEnv(at === 0 ? undefined : args[0], env);
}
