/** Puts a signed `.app` where the person starts it from, and takes it away again. */
import { lstat, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { assertTimerMs } from '../../internal/deadline';
import { errnoOf } from '../../internal/errno';
import { sleep } from '../../internal/timers';
import {
  CHMOD_PATH,
  CHOWN_PATH,
  DITTO_PATH,
  LSAPPINFO_PATH,
  OPEN_PATH,
  runOrRefuse,
} from './app-command';
import { MacosAppError } from './app-error';
import { type MacosBundleSwapAdapter, replaceAppBundle } from './bundle-swap';
import { type VerifiedBundleSignature, verifySignedBundle } from './codesign-verify';
import { forgetRegistration, registerBundle } from './launch-services';
import {
  createDefaultMacosCommandRunner,
  type MacosCommandRunner,
  PS_PATH,
} from './runner';

const PLUTIL = '/usr/bin/plutil';
const DEFAULT_QUIT_TIMEOUT_MS = 10_000;
const QUIT_POLL_MS = 100;

/** An installed app: where it is and whose it has to be. */
export interface MacosAppPlace {
  /** Absolute path ending in `.app`, for example `~/Applications/Home.app` written out. */
  readonly bundlePath: string;
  readonly bundleIdentifier: string;
  readonly runner?: MacosCommandRunner;
}

/** Options for {@link installMacosApp}. */
export interface InstallMacosAppOptions extends MacosAppPlace {
  /** Absolute path of the signed app: an `.app` directory, or a `.zip` that holds one. */
  readonly source: string;
  /** The Team ID the app has to be signed with. */
  readonly teamIdentifier: string;
  /**
   * What to do with the app that runs now. `quit` ends it before the replacement; `leave` does not
   * touch it, which a service needs, because launchd starts it again. Default `quit`.
   */
  readonly running?: 'quit' | 'leave';
  /** How long the running app may take to quit. Default ten seconds. */
  readonly quitTimeoutMs?: number;
  /** Start the app when it is installed. Default `false`. */
  readonly open?: boolean;
  /**
   * Arguments with which the app starts without its window, for `open`. With them an app that ran
   * without a Dock icon stays that way: it is started in the background with these arguments, and
   * left alone when it did not have to quit. Without them it is opened as by a person.
   */
  readonly quietArgs?: readonly string[];
  /**
   * `root` gives the app to root, so that no program of the person can change it: for the app of a
   * service with `runAs`. Only root can do that.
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
    await runOrRefuse(runner, PLUTIL, [
      '-extract',
      key,
      'raw',
      join(app, 'Contents', 'Info.plist'),
    ])
  ).trim();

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

/** The processes that run the app's main program; helpers inside the app are not counted. */
async function pidsOf(app: string, runner: MacosCommandRunner): Promise<number[]> {
  const executable = join(
    app,
    'Contents',
    'MacOS',
    await plistText(runner, app, 'CFBundleExecutable'),
  );
  const table = await runOrRefuse(runner, PS_PATH, ['-axo', 'pid=,comm=']);
  return table.split('\n').flatMap((line) => {
    const [, pid, command] = /^\s*(\d+)\s+(.+)$/.exec(line) ?? [];
    return command === executable ? [Number(pid)] : [];
  });
}

/**
 * Whether the app runs without a Dock icon. A service inside the app has the same program but is no
 * app to macOS, which then answers with nothing; so every process is asked.
 */
async function runsWithoutDockIcon(
  app: string,
  runner: MacosCommandRunner,
): Promise<boolean> {
  const types: (string | undefined)[] = [];
  for (const pid of await pidsOf(app, runner)) {
    const args = ['info', '-only', 'ApplicationType', String(pid)];
    const { exitCode, stdout } = await runner.runCommand(LSAPPINFO_PATH, args);
    if (exitCode === 0) types.push(/\btype="(\w+)"/.exec(stdout)?.[1]);
  }
  return types.includes('UIElement') && !types.includes('Foreground');
}

async function quit(
  app: string,
  timeoutMs: number,
  runner: MacosCommandRunner,
): Promise<void> {
  for (const pid of await pidsOf(app, runner)) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch (error) {
      if (errnoOf(error) !== 'ESRCH') throw error;
    }
  }
  const deadline = performance.now() + timeoutMs;
  while ((await pidsOf(app, runner)).length > 0) {
    if (performance.now() >= deadline)
      throw new MacosAppError(
        'STILL_RUNNING',
        `${app} did not quit within ${timeoutMs} ms`,
      );
    await sleep(QUIT_POLL_MS);
  }
}

/** The app inside an archive, unpacked into `work`. */
async function unpack(
  source: string,
  work: string,
  runner: MacosCommandRunner,
): Promise<string> {
  const unpacked = join(work, 'unpacked.noindex');
  await runOrRefuse(runner, DITTO_PATH, ['-x', '-k', source, unpacked]);
  const apps = (await readdir(unpacked)).filter((name) => name.endsWith('.app'));
  const [app] = apps;
  if (app === undefined || apps.length > 1)
    throw new MacosAppError('INVALID_CONFIG', `${source} has to hold exactly one app`);
  return join(unpacked, app);
}

/**
 * Installs or updates an app. The signature of the new one is checked before the running one is
 * asked to quit, so a damaged or foreign build changes nothing; it is checked again in place, and
 * the previous app comes back when that fails.
 */
export async function installMacosApp(
  options: InstallMacosAppOptions,
): Promise<InstalledMacosApp> {
  const runner = options.runner ?? createDefaultMacosCommandRunner();
  const quitTimeoutMs = options.quitTimeoutMs ?? DEFAULT_QUIT_TIMEOUT_MS;
  assertTimerMs('installMacosApp quitTimeoutMs', quitTimeoutMs);
  if (!options.source.startsWith('/'))
    throw new MacosAppError(
      'INVALID_CONFIG',
      `source must be an absolute path: ${options.source}`,
    );
  const present = await requireOwnApp(options, runner);
  const verify = (path: string) =>
    verifySignedBundle({
      bundlePath: path,
      expectedBundleId: options.bundleIdentifier,
      expectedTeamId: options.teamIdentifier,
      requireHardenedRuntime: true,
      runner,
    });
  const { open = false, quietArgs } = options;
  const quiet =
    open &&
    quietArgs !== undefined &&
    present &&
    (await runsWithoutDockIcon(options.bundlePath, runner));
  const work = await mkdtemp(join(tmpdir(), 'stitchkit-app-'));
  try {
    const source = options.source.endsWith('.zip')
      ? await unpack(options.source, work, runner)
      : options.source;
    const offered = await verify(source);
    if (present && options.force !== true) {
      // One that no longer verifies is not current, whatever its version says.
      const standing = await verify(options.bundlePath).catch(() => undefined);
      if (standing?.cdHash === offered.cdHash) {
        if (open && !quiet) await runOrRefuse(runner, OPEN_PATH, [options.bundlePath]);
        return { state: 'current', bundlePath: options.bundlePath, signature: standing };
      }
    }
    if (present && options.running !== 'leave')
      await quit(options.bundlePath, quitTimeoutMs, runner);
    await mkdir(dirname(options.bundlePath), { recursive: true });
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
          await runOrRefuse(runner, CHMOD_PATH, ['-R', 'go-w', target]);
        }
      },
      verify,
    });
    if (open && !quiet) await runOrRefuse(runner, OPEN_PATH, [options.bundlePath]);
    else if (quiet && options.running !== 'leave')
      await runOrRefuse(runner, OPEN_PATH, [
        '-g',
        options.bundlePath,
        '--args',
        ...quietArgs,
      ]);
    return {
      state: present ? 'updated' : 'installed',
      bundlePath: options.bundlePath,
      signature: verified ?? offered,
    };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/** Reads what stands at the app's place. Another product there is a refusal. */
export async function inspectMacosApp(place: MacosAppPlace): Promise<MacosAppStatus> {
  const runner = place.runner ?? createDefaultMacosCommandRunner();
  const { bundlePath } = place;
  if (!(await requireOwnApp(place, runner)))
    return { installed: false, version: null, pids: [], bundlePath };
  return {
    installed: true,
    version: await plistText(runner, bundlePath, 'CFBundleShortVersionString'),
    pids: await pidsOf(bundlePath, runner),
    bundlePath,
  };
}

/** Quits and removes the app; answers `false` when there was none. Its data stays. */
export async function uninstallMacosApp(
  place: MacosAppPlace & { readonly quitTimeoutMs?: number },
): Promise<boolean> {
  const runner = place.runner ?? createDefaultMacosCommandRunner();
  const quitTimeoutMs = place.quitTimeoutMs ?? DEFAULT_QUIT_TIMEOUT_MS;
  assertTimerMs('uninstallMacosApp quitTimeoutMs', quitTimeoutMs);
  if (!(await requireOwnApp(place, runner))) return false;
  await quit(place.bundlePath, quitTimeoutMs, runner);
  await forgetRegistration({ bundlePath: place.bundlePath, runner });
  await rm(place.bundlePath, { recursive: true });
  return true;
}
