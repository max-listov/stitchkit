/**
 * The environment of a command on its way through a process of this package.
 *
 * The guard, a work root and a helper that gives up the rights of its service are this same program,
 * started before the command. The variables of the command must not act on them: `BUN_OPTIONS` or
 * `NODE_OPTIONS` would load a file with the rights of the service, and `BUN_BE_BUN` would start Bun
 * instead of the program. So each travels under another name, and only the command gets its own.
 */
import { isBunVirtualEntry } from './package-entry';

/** What stands before the name of a variable of the command. */
const CARRIED = '__STITCHKIT_CARRIED_';
/** Says that they are carried, and names what this process has only for itself. */
const MARK = '__STITCHKIT_CARRIES';

/** What a process of the package has from the one that starts it, and never from the command. */
const OWN = [
  ...['PATH', 'HOME', 'TMPDIR', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TZ'],
  'LD_LIBRARY_PATH',
];

/**
 * `BUN_BE_BUN` this process was started with. A compiled program that runs a file this way is Bun only
 * as long as the variable is there, and an application may drop it from its environment later.
 */
const STARTED_AS_BUN =
  typeof process === 'undefined' ? undefined : process.env?.BUN_BE_BUN || undefined;

/**
 * The environment for a process of the package, with the one of the command in it. `entry` is the file it
 * is started from, and `undefined` or a virtual one for a compiled program. `env` is what the command
 * would get from a direct start: `undefined` is that of this process.
 */
export function carryEnv(
  entry: string | undefined,
  env: NodeJS.ProcessEnv | undefined,
  startedAsBun = STARTED_AS_BUN,
): Record<string, string> {
  const own: Record<string, string> = {};
  for (const name of OWN) {
    const value = process.env[name];
    if (value !== undefined) own[name] = value;
  }
  // With it a compiled program is Bun and never reaches its own bootstrap; a file needs it when this
  // process is a compiled program that runs as Bun, or the program would run itself and not the file.
  if (startedAsBun !== undefined && entry !== undefined && !isBunVirtualEntry(entry))
    own.BUN_BE_BUN = startedAsBun;
  const carrying: Record<string, string> = { ...own, [MARK]: Object.keys(own).join(',') };
  for (const [name, value] of Object.entries(env ?? process.env))
    if (value !== undefined) carrying[`${CARRIED}${name}`] = value;
  return carrying;
}

/**
 * The environment of the command, or `undefined` in a process that carries none. What was added on the
 * way belongs to it too: a terminal multiplexer that starts a work root names its terminal there.
 */
export function carriedEnv(env: NodeJS.ProcessEnv): Record<string, string> | undefined {
  const mark = env[MARK];
  if (mark === undefined) return undefined;
  const own = new Set([MARK, ...mark.split(',')]);
  const added: Record<string, string> = {};
  const carried: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || own.has(name)) continue;
    if (name.startsWith(CARRIED)) carried[name.slice(CARRIED.length)] = value;
    else added[name] = value;
  }
  return { ...added, ...carried };
}

/** {@link carriedEnv} for a process that has nothing to start without it. */
export function requireCarriedEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const carried = carriedEnv(env);
  if (!carried) throw new Error('The environment of the command is missing');
  return carried;
}
