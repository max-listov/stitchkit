/**
 * Whose service it is: of the person who is logged in, or of the machine under an account of its
 * own. From that follow the place of the definition, the domain of launchd and who may change it.
 */
import { chown, lstat, mkdir, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { errnoOf } from '../../internal/errno';
import type { LaunchdDomainTarget } from '../launchd-inspect';
import { accountHome, accountOf } from './account-home';
import { MacosAppError } from './app-error';
import { NO_HOME } from './launcher-job';
import type { MacosCommandRunner } from './runner';
import type { AnyMacosServiceOptions } from './service-options';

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
  /** Makes the directories the service writes to, and gives them to its account. */
  prepare(): Promise<void>;
  /** Refuses programs that somebody but root can replace: they would get the rights of the account. */
  assertClosed(paths: readonly string[]): Promise<void>;
}

export function scopeOf(
  options: AnyMacosServiceOptions,
  runner: MacosCommandRunner,
  machine: ServiceMachine,
): ServiceScope {
  const { label, runAs } = options;
  const logDirectory = dirname(options.logPath);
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
      prepare: async () => void (await mkdir(logDirectory, { recursive: true })),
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
      'runAs needs homeDirectory, the absolute path of the directory the service keeps its files in',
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
      const account = await accountOf(runner, runAs);
      const hasLauncher = options.bundle && !('executable' in options.program);
      if (hasLauncher && account.home !== NO_HOME && account.home !== home)
        throw new MacosAppError(
          'INVALID_CONFIG',
          `The launcher gives the program ${account.home}, the home the system keeps for ${runAs}: make that ${NO_HOME} or homeDirectory`,
        );
    },
    async prepare() {
      const { uid, gid } = await accountOf(runner, runAs);
      const give = (path: string) => chown(path, uid, gid);
      // Whoever could rename the directory could put another one in its place.
      await assertRootAbove(home, machine);
      try {
        await mkdir(home, { mode: 0o700 });
        await give(home);
      } catch (error) {
        if (errnoOf(error) !== 'EEXIST') throw error;
        const standing = await lstat(home);
        if (!standing.isDirectory() || standing.uid !== uid)
          throw new MacosAppError(
            'INVALID_CONFIG',
            `${home} is not a directory of ${runAs}`,
          );
      }
      if ((await mkdir(logDirectory, { recursive: true })) !== undefined)
        await give(logDirectory);
    },
    async assertClosed(paths) {
      for (const path of paths) {
        await assertOnlyRootWrites(path, machine);
        await assertReadable(path, runAs, machine);
      }
    },
  };
}

/** Refuses a file or a directory that somebody but root can change. */
async function assertRootAlone(at: string, { rootUid }: ServiceMachine) {
  const stats = await lstat(at).catch((cause: unknown) => {
    throw new MacosAppError('INVALID_CONFIG', `There is no ${at}`, { cause });
  });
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
}

/** Refuses a program its account cannot open: launchd would only say that it does not start. */
async function assertReadable(
  path: string,
  account: string,
  { root }: ServiceMachine,
): Promise<void> {
  const closed = (at: string) =>
    new MacosAppError(
      'INVALID_CONFIG',
      `${at} is closed to ${account}, so the service could not start`,
    );
  const inside = async (at: string): Promise<void> => {
    const stats = await lstat(at);
    if (stats.isSymbolicLink()) return;
    const isDirectory = stats.isDirectory();
    if ((stats.mode & 0o005) === 0 || (isDirectory && (stats.mode & 0o001) === 0))
      throw closed(at);
    for (const name of isDirectory ? await readdir(at) : []) await inside(join(at, name));
  };
  const place = await realpath(path);
  for (
    let at = dirname(place);
    at !== dirname(at) && at !== resolve(root);
    at = dirname(at)
  )
    if (((await lstat(at)).mode & 0o001) === 0) throw closed(at);
  await inside(place);
}

/** Every directory a path can be replaced through. */
async function assertRootAbove(path: string, machine: ServiceMachine): Promise<void> {
  for (let at = dirname(path); ; at = dirname(at)) {
    await assertRootAlone(at, machine);
    if (at === dirname(at) || at === resolve(machine.root)) return;
  }
}

/** The path itself, everything in it, and every directory it can be replaced through. */
async function assertOnlyRootWrites(
  path: string,
  machine: ServiceMachine,
): Promise<void> {
  const inside = async (at: string): Promise<void> => {
    if (!(await assertRootAlone(at, machine)).isDirectory()) return;
    for (const name of await readdir(at)) await inside(join(at, name));
  };
  // A link on the way is followed by launchd, so the place it leads to counts as well.
  for (const place of new Set([path, await realpath(path)])) {
    await inside(place);
    await assertRootAbove(place, machine);
  }
}
