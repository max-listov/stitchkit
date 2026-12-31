/** Puts a signed `.app` where the person starts it from, and takes it away again. */
import { lstat, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { assertTimerMs } from '../../internal/deadline';
import { errnoOf } from '../../internal/errno';
import { PS_PATH } from '../../internal/process-identity';
import { sleep } from '../../internal/timers';
import { isTrialHome } from './account-home';
import {
  CHMOD_PATH,
  CHOWN_PATH,
  DITTO_PATH,
  LSAPPINFO_PATH,
  OPEN_PATH,
  PLUTIL_PATH,
  runOrRefuse,
} from './app-command';
import { MacosAppError } from './app-error';
import { removeAbandonedCandidates } from './bundle-candidates';
import { resolveMacosBundleStagingRoot } from './bundle-staging';
import { replaceAppBundle } from './bundle-swap';
import type { MacosBundleSwapAdapter } from './bundle-swap-adapter';
import { type VerifiedBundleSignature, verifySignedBundle } from './codesign-verify';
import { forgetRegistration, registerBundle } from './launch-services';
import {
  createDefaultMacosCommandRunner,
  type MacosCommandRunner,
  OSASCRIPT_PATH,
} from './runner';
import { ownTeamIdentifier, requireEmbeddedFile } from './signature';

const DEFAULT_QUIT_TIMEOUT_MS = 10_000;
const QUIT_POLL_MS = 10;

/** An installed app: where it is and whose it has to be. */
export interface MacosAppPlace {
  /** Absolute path ending in `.app`, for example `~/Applications/Home.app` written out. */
  readonly bundlePath: string;
  readonly bundleIdentifier: string;
  readonly runner?: MacosCommandRunner;
}

/** Options for {@link installMacosApp}. */
export interface InstallMacosAppOptions extends MacosAppPlace {
  /**
   * The signed app: the absolute path of an `.app` directory or of a `.zip` that holds one, or the
   * name of a `.zip` this program carries, one of the `files` of `buildBunProgram`.
   */
  readonly source: string | { readonly embedded: string };
  /**
   * The Team ID the app has to be signed with. Default: the one this running program is signed with,
   * so a release takes only an app of the same developer.
   */
  readonly teamIdentifier?: string;
  /**
   * What to do with the app that runs now. `quit` ends it when the new one is copied and checked, right
   * before it takes the place, and starts it again if that fails; `leave` does not touch it, which a service needs, because launchd starts it again. Default `quit`.
   */
  readonly running?: 'quit' | 'leave';
  /** How long the running app may take to quit. Default ten seconds. */
  readonly quitTimeoutMs?: number;
  /**
   * Start the app when it is installed. Default `false`. With `'behind'` it comes to the front only when it was there:
   * one that did not run starts in the background too, with `behindArgs`.
   */
  readonly open?: boolean | 'behind';
  /**
   * Arguments with which the app starts without its window, for `open`. With them an app that ran
   * without a Dock icon stays that way: it is started in the background with these arguments, and
   * left alone when it did not have to quit. Without them it is opened as by a person.
   */
  readonly quietArgs?: readonly string[];
  /**
   * Arguments with which the app opens its window without coming to the front, for `open`. An app that
   * had a window while the person worked in another one is started in the background after the update,
   * with these arguments; the same build is left alone. `StitchApp` understands `--behind`.
   */
  readonly behindArgs?: readonly string[];
  /**
   * `root` gives the app to root, so that no program of the person can change it and every account can
   * run it: for the app of a service with `runAs`. Only root can do that.
   */
  readonly owner?: 'root';
  /** Replace the app even when the same build is already there. */
  readonly force?: boolean;
  readonly adapter?: Partial<MacosBundleSwapAdapter>;
}

/** What {@link installMacosApp} did. */
export interface InstalledMacosApp {
  /** `current`: this very build was already there and nothing was touched. */
  readonly state: 'installed' | 'updated' | 'current';
  readonly bundlePath: string;
  readonly signature: VerifiedBundleSignature;
}

/** What stands at an app's place. */
export interface MacosAppStatus {
  readonly installed: boolean;
  readonly version: string | null;
  /** Processes that run the app's main program. */
  readonly pids: readonly number[];
  readonly bundlePath: string;
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return false;
    throw error;
  }
}

const plistText = async (runner: MacosCommandRunner, app: string, key: string) =>
  (
    await runOrRefuse(runner, PLUTIL_PATH, [
      '-extract',
      key,
      'raw',
      join(app, 'Contents', 'Info.plist'),
    ])
  ).trim();

/**
 * Whether the app is in the folder of the whole Mac, and this is a trial in another home. The folder
 * is the same from every home, so the trial would find the app that the person works with.
 */
const isAppOfPerson = async (
  { bundlePath }: MacosAppPlace,
  runner: MacosCommandRunner,
): Promise<boolean> =>
  resolve(bundlePath).startsWith('/Applications/') && (await isTrialHome(runner));

/** Refuses a place where another product stands; answers whether anything stands there. */
async function requireOwnApp(
  place: MacosAppPlace,
  runner: MacosCommandRunner,
): Promise<boolean> {
  const { bundlePath, bundleIdentifier } = place;
  if (!(await exists(bundlePath))) return false;
  const owner = await plistText(runner, bundlePath, 'CFBundleIdentifier');
  if (owner !== bundleIdentifier) {
    throw new MacosAppError(
      'FOREIGN_OWNER',
      `${bundlePath} belongs to ${owner || 'an unnamed app'}, not to ${bundleIdentifier}`,
      owner ? { owner } : {},
    );
  }
  return true;
}

async function mainProgramOf(app: string, runner: MacosCommandRunner): Promise<string> {
  const name = await plistText(runner, app, 'CFBundleExecutable');
  return join(app, 'Contents', 'MacOS', name);
}

/** The processes that run this file. */
async function pidsRunning(
  executable: string,
  runner: MacosCommandRunner,
): Promise<number[]> {
  const table = await runOrRefuse(runner, PS_PATH, ['-axo', 'pid=,comm=']);
  return table.split('\n').flatMap((line) => {
    const [, pid, command] = /^\s*(\d+)\s+(.+)$/.exec(line) ?? [];
    return command === executable ? [Number(pid)] : [];
  });
}

/** The processes that run the app's main program; helpers inside the app are not counted. */
const pidsOf = async (app: string, runner: MacosCommandRunner): Promise<number[]> =>
  pidsRunning(await mainProgramOf(app, runner), runner);

/**
 * How the person has the app: only in the menu bar, with a Dock icon behind another app, or in front.
 * A service inside the app has the same program but is no app to macOS, which then answers with
 * nothing; so every process is asked.
 */
async function presenceOf(
  app: string,
  runner: MacosCommandRunner,
): Promise<'none' | 'menu-bar' | 'behind' | 'front'> {
  const pids = await pidsOf(app, runner);
  const types: (string | undefined)[] = [];
  for (const pid of pids) {
    const args = ['info', '-only', 'ApplicationType', String(pid)];
    const { exitCode, stdout } = await runner.runCommand(LSAPPINFO_PATH, args);
    if (exitCode === 0) types.push(/\btype="(\w+)"/.exec(stdout)?.[1]);
  }
  if (!types.includes('Foreground'))
    return types.includes('UIElement') ? 'menu-bar' : 'none';
  const ask =
    "ObjC.import('AppKit');function run(){return $.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier}";
  const front = await runner.runCommand(OSASCRIPT_PATH, ['-l', 'JavaScript', '-e', ask]);
  const pid = front.exitCode === 0 ? Number.parseInt(front.stdout, 10) : Number.NaN;
  // Without an answer the app opens as it did before anybody asked.
  return Number.isNaN(pid) || pids.includes(pid) ? 'front' : 'behind';
}

/** Sends a signal, or with `0` only asks; `false` when there is no such process. */
function reached(pid: number, signal: 'SIGTERM' | 0): boolean {
  try {
    process.kill(pid, signal);
    return true;
  } catch (error) {
    if (errnoOf(error) === 'ESRCH') return false;
    throw error;
  }
}

/** Ends the app; answers whether it ran. */
async function quit(
  app: string,
  timeoutMs: number,
  runner: MacosCommandRunner,
): Promise<boolean> {
  const executable = await mainProgramOf(app, runner);
  const asked = await pidsRunning(executable, runner);
  if (asked.length === 0) return false;
  for (const pid of asked) reached(pid, 'SIGTERM');
  const deadline = performance.now() + timeoutMs;
  const waited = new Set(asked);
  // One that started since is waited for too. Reading the table of all processes is slow, and from the
  // end of the app on the person sees nothing: an app that ends sooner was looked for a moment ago.
  void pidsRunning(executable, runner).then(
    (pids) => {
      for (const pid of pids) waited.add(pid);
    },
    () => undefined,
  );
  while ([...waited].some((pid) => reached(pid, 0))) {
    if (performance.now() >= deadline)
      throw new MacosAppError(
        'STILL_RUNNING',
        `${app} did not quit within ${timeoutMs} ms`,
      );
    await sleep(QUIT_POLL_MS);
  }
  return true;
}

/** Whether all of the app belongs to root, and everybody may read it and nobody else change it. */
async function isGivenToRoot(path: string): Promise<boolean> {
  const stats = await lstat(path);
  if (stats.uid !== 0) return false;
  if (stats.isSymbolicLink()) return true;
  const isDirectory = stats.isDirectory();
  const wanted = isDirectory ? 0o055 : 0o044;
  if ((stats.mode & wanted) !== wanted || (stats.mode & 0o022) !== 0) return false;
  for (const name of isDirectory ? await readdir(path) : [])
    if (!(await isGivenToRoot(join(path, name)))) return false;
  return true;
}

/** Which folder this is, whatever it is called now. */
async function folderIdentity(path: string): Promise<string> {
  const { dev, ino } = await lstat(path, { bigint: true });
  return `${dev}:${ino}`;
}

/** The app itself: where it stands, or unpacked into `work`. */
async function appOf(
  given: InstallMacosAppOptions['source'],
  work: string,
  runner: MacosCommandRunner,
): Promise<string> {
  let source: string;
  if (typeof given === 'string') {
    source = given;
    if (!(await exists(source)))
      throw new MacosAppError('SOURCE_MISSING', `There is no app at ${source}`);
    if (!source.endsWith('.zip')) return source;
  } else {
    source = join(work, 'app.zip');
    const file = requireEmbeddedFile(given.embedded);
    await writeFile(source, new Uint8Array(await file.arrayBuffer()));
  }
  const unpacked = join(work, 'unpacked.noindex');
  await runOrRefuse(runner, DITTO_PATH, ['-x', '-k', source, unpacked]);
  const apps = (await readdir(unpacked)).filter((name) => name.endsWith('.app'));
  const [app] = apps;
  if (app === undefined || apps.length > 1)
    throw new MacosAppError('INVALID_CONFIG', `${source} has to hold exactly one app`);
  return join(unpacked, app);
}

/**
 * Installs or updates an app. The new one is copied next to the place and its signature is checked
 * there before the running one is asked to quit, so a damaged or foreign build changes nothing and
 * the person sees the shortest gap. What stands in place after the exchange has to be the folder that
 * was checked; when it is not and does not verify, the previous app comes back and starts again.
 */
export async function installMacosApp(
  options: InstallMacosAppOptions,
): Promise<InstalledMacosApp> {
  const runner = options.runner ?? createDefaultMacosCommandRunner();
  const quitTimeoutMs = options.quitTimeoutMs ?? DEFAULT_QUIT_TIMEOUT_MS;
  assertTimerMs('installMacosApp quitTimeoutMs', quitTimeoutMs);
  if (typeof options.source === 'string' && !options.source.startsWith('/'))
    throw new MacosAppError(
      'INVALID_CONFIG',
      `source must be an absolute path: ${options.source}`,
    );
  if (await isAppOfPerson(options, runner))
    throw new MacosAppError(
      'FOREIGN_HOME',
      `${homedir()} is not the home directory of this account, so ${options.bundlePath} is not touched`,
    );
  const present = await requireOwnApp(options, runner);
  const team = options.teamIdentifier ?? (await ownTeamIdentifier(runner));
  const verify = (path: string) =>
    verifySignedBundle({
      bundlePath: path,
      expectedBundleId: options.bundleIdentifier,
      expectedTeamId: team,
      requireHardenedRuntime: true,
      runner,
    });
  const { open = false, quietArgs, behindArgs = [] } = options;
  const presence =
    open !== false && present ? await presenceOf(options.bundlePath, runner) : 'none';
  /** With what the app starts again in the background; `undefined` opens it as by a person. */
  const background =
    presence === 'menu-bar' && quietArgs
      ? quietArgs
      : presence === 'behind' || (open === 'behind' && presence !== 'front')
        ? behindArgs
        : undefined;
  const start = () =>
    runOrRefuse(
      runner,
      OPEN_PATH,
      background
        ? [
            ...['-g', options.bundlePath],
            ...(background.length > 0 ? ['--args', ...background] : []),
          ]
        : [options.bundlePath],
    );
  /** One that runs in the background is left alone when it did not have to quit. */
  const needsStart = open !== false && (!background || presence === 'none');
  const work = await mkdtemp(join(tmpdir(), 'stitchkit-app-'));
  try {
    const source = await appOf(options.source, work, runner);
    const offered = await verify(source);
    if (present && options.force !== true) {
      // One that no longer verifies is not current, whatever its version says.
      const standing = await verify(options.bundlePath).catch(() => undefined);
      const isInOrder =
        options.owner !== 'root' || (await isGivenToRoot(options.bundlePath));
      if (standing?.cdHash === offered.cdHash && isInOrder) {
        await removeAbandonedCandidates({
          stagingRoot: await resolveMacosBundleStagingRoot(options),
          forget: (bundlePath) => forgetRegistration({ bundlePath, runner }),
        });
        if (needsStart) await start();
        return { state: 'current', bundlePath: options.bundlePath, signature: standing };
      }
    }
    await mkdir(dirname(options.bundlePath), { recursive: true });
    let hasQuit = false;
    let isInPlace = false;
    let checked: { folder: string; signature: VerifiedBundleSignature } | undefined;
    const { verified } = await replaceAppBundle<VerifiedBundleSignature>({
      bundlePath: options.bundlePath,
      bundleIdentifier: options.bundleIdentifier,
      adapter: {
        registerBundle: (path) => registerBundle({ bundlePath: path, runner }),
        forgetRegistration: async (path) => {
          await forgetRegistration({ bundlePath: path, runner });
        },
        ...options.adapter,
      },
      stage: async (target) => {
        await runOrRefuse(runner, DITTO_PATH, [source, target]);
        if (options.owner === 'root') {
          // ditto keeps the owner and the rights the files had.
          await runOrRefuse(runner, CHOWN_PATH, ['-Rh', 'root:wheel', target]);
          await runOrRefuse(runner, CHMOD_PATH, ['-R', 'go+rX,go-w', target]);
        }
      },
      verify: async (path, phase) => {
        const folder = await folderIdentity(path);
        // The exchange renames the folder. Reading every byte of it again keeps the person waiting.
        if (phase === 'post-swap' && checked?.folder === folder) return checked.signature;
        const signature = await verify(path);
        checked = { folder, signature };
        return signature;
      },
      beforeSwap: async () => {
        if (present && options.running !== 'leave')
          hasQuit = await quit(options.bundlePath, quitTimeoutMs, runner);
      },
      afterSwap: async () => {
        isInPlace = true;
        if (needsStart || (background && options.running !== 'leave')) await start();
      },
    }).catch(async (error: unknown) => {
      // The person had the app open, so the previous one is given back open. The reason is `error`.
      if (hasQuit && !isInPlace && open !== false) await start().catch(() => undefined);
      throw error;
    });
    return {
      state: present ? 'updated' : 'installed',
      bundlePath: options.bundlePath,
      signature: verified ?? offered,
    };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/**
 * Reads what stands at the app's place. Another product there is a refusal. For a process with
 * another `HOME` nothing is installed in `/Applications`.
 */
export async function inspectMacosApp(place: MacosAppPlace): Promise<MacosAppStatus> {
  const runner = place.runner ?? createDefaultMacosCommandRunner();
  const { bundlePath } = place;
  if ((await isAppOfPerson(place, runner)) || !(await requireOwnApp(place, runner)))
    return { installed: false, version: null, pids: [], bundlePath };
  return {
    installed: true,
    version: await plistText(runner, bundlePath, 'CFBundleShortVersionString'),
    pids: await pidsOf(bundlePath, runner),
    bundlePath,
  };
}

/** Quits a running app using the same path `installMacosApp` and `uninstallMacosApp` use. */
export async function quitMacosApp(
  place: MacosAppPlace,
  timeoutMs = DEFAULT_QUIT_TIMEOUT_MS,
): Promise<void> {
  const runner = place.runner ?? createDefaultMacosCommandRunner();
  assertTimerMs('quitMacosApp quitTimeoutMs', timeoutMs);
  if ((await isAppOfPerson(place, runner)) || !(await requireOwnApp(place, runner))) {
    return;
  }
  await quit(place.bundlePath, timeoutMs, runner);
}

/** Quits and removes the app; answers `false` when {@link inspectMacosApp} sees none. Its data stays. */
export async function uninstallMacosApp(
  place: MacosAppPlace & { readonly quitTimeoutMs?: number },
): Promise<boolean> {
  const runner = place.runner ?? createDefaultMacosCommandRunner();
  const quitTimeoutMs = place.quitTimeoutMs ?? DEFAULT_QUIT_TIMEOUT_MS;
  assertTimerMs('uninstallMacosApp quitTimeoutMs', quitTimeoutMs);
  if ((await isAppOfPerson(place, runner)) || !(await requireOwnApp(place, runner)))
    return false;
  await quit(place.bundlePath, quitTimeoutMs, runner);
  await forgetRegistration({ bundlePath: place.bundlePath, runner });
  await rm(place.bundlePath, { recursive: true });
  return true;
}
