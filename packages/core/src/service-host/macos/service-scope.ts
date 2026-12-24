/**
 * Whose service it is: of the person who is logged in, or of the machine under an account of its
 * own. From that follow the place of the definition, the domain of launchd and who may change it.
 */
import { lstat, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { LaunchdDomainTarget } from '../launchd-inspect';
import { accountHome } from './account-home';
import { MacosAppError } from './app-error';
import type { MacosCommandRunner } from './runner';
import type { MacosServiceOptions } from './service-options';

/** What a service of the machine finds there; a test has a machine of its own. */
export interface ServiceMachine {
  /** The directory that holds `Library`. */
  readonly root: string;
  /** The user this process runs as. */
  readonly uid: number | undefined;
  /** The user whose files nobody else can change. */
  readonly rootUid: number;
}

export const thisMachine = (): ServiceMachine => ({
  root: '/',
  uid: process.geteuid?.(),
  rootUid: 0,
});

/** Where the apps of the services of a machine stand; only root can write there. */
export const machineAppDirectory = (root = '/') =>
  join(root, 'Library', 'PrivilegedHelperTools');

const ACCOUNT = /^[A-Za-z_][A-Za-z0-9._-]*$/;
const WRITABLE_BY_OTHERS = 0o022;
const STICKY = 0o1000;

export interface ServiceScope {
  readonly home: string;
  readonly plistPath: string;
  readonly plistMode: number;
  readonly target: { readonly uid?: number; readonly domain: LaunchdDomainTarget };
  /** launchd has one list of jobs for an account, whatever `HOME` says. */
  isForeignHome(): Promise<boolean>;
  /** Refuses a caller that launchd would refuse half way. */
  assertMayChange(): Promise<void>;
  /** Refuses programs that somebody but root can replace: they would get the rights of the account. */
  assertClosed(paths: readonly string[]): Promise<void>;
}

export function scopeOf(
  options: MacosServiceOptions,
  runner: MacosCommandRunner,
  machine: ServiceMachine,
): ServiceScope {
  const { label, runAs } = options;
  const home = options.homeDirectory ?? homedir();
  if (runAs === undefined) {
    const { uid } = machine;
    return {
      home,
      plistPath: join(home, 'Library', 'LaunchAgents', `${label}.plist`),
      plistMode: 0o600,
      get target() {
        if (uid === undefined)
          throw new MacosAppError(
            'INVALID_CONFIG',
            'A launchd service needs a POSIX user',
          );
        return { uid, domain: 'auto' as const };
      },
      isForeignHome: async () =>
        !options.adapter && resolve(await accountHome(runner)) !== resolve(home),
      assertMayChange: async () => undefined,
      assertClosed: async () => undefined,
    };
  }
  if (!ACCOUNT.test(runAs) || runAs === 'root')
    throw new MacosAppError(
      'INVALID_CONFIG',
      `runAs names an account other than root, got ${JSON.stringify(runAs)}`,
    );
  if (options.homeDirectory === undefined || !isAbsolute(home))
    throw new MacosAppError(
      'INVALID_CONFIG',
      'runAs needs homeDirectory, the absolute path of the home of that account',
    );
  return {
    home,
    plistPath: join(machine.root, 'Library', 'LaunchDaemons', `${label}.plist`),
    // Anybody may read what runs on the machine; launchd takes no definition others can write.
    plistMode: 0o644,
    target: { domain: 'system' },
    isForeignHome: async () => false,
    async assertMayChange() {
      if (machine.uid !== machine.rootUid)
        throw new MacosAppError(
          'ROOT_REQUIRED',
          `The service ${label} runs as ${runAs} for the whole machine, so only root may change it`,
        );
      const known = await accountHome(runner, runAs);
      if (resolve(known) !== resolve(home))
        throw new MacosAppError(
          'FOREIGN_HOME',
          `The home directory of ${runAs} is ${known}, not ${home}`,
        );
    },
    async assertClosed(paths) {
      for (const path of paths) await assertOnlyRootWrites(path, machine);
    },
  };
}

/** The path itself, everything in it, and every directory it can be replaced through. */
async function assertOnlyRootWrites(
  path: string,
  { root, rootUid }: ServiceMachine,
): Promise<void> {
  const check = async (at: string) => {
    const stats = await lstat(at);
    // Nobody can replace a file of root in a directory with the sticky bit.
    const open =
      !stats.isSymbolicLink() &&
      (stats.mode & WRITABLE_BY_OTHERS) !== 0 &&
      !(stats.isDirectory() && (stats.mode & STICKY) !== 0);
    if (stats.uid !== rootUid || open)
      throw new MacosAppError(
        'INVALID_CONFIG',
        `${at} can be changed by somebody else than root, who would get the rights of the service`,
      );
    return stats;
  };
  const inside = async (at: string): Promise<void> => {
    if (!(await check(at)).isDirectory()) return;
    for (const name of await readdir(at)) await inside(join(at, name));
  };
  // A link on the way is followed by launchd, so the place it leads to counts as well.
  for (const place of new Set([path, await realpath(path)])) {
    await inside(place);
    for (let at = dirname(place); ; at = dirname(at)) {
      await check(at);
      if (at === dirname(at) || at === resolve(root)) break;
    }
  }
}
