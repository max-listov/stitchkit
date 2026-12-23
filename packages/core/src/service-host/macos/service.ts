/**
 * A service that launchd keeps running for one user, with its program inside a signed app or in a
 * signed file of its own: one call installs it, one restarts it, one stops it, one reads it and one
 * removes it.
 */
import { access, constants, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { raceAbort } from '../../internal/abort-race';
import { assertTimerMs, withSignalDeadline } from '../../internal/deadline';
import { messageOf } from '../../internal/error-message';
import { sleep } from '../../internal/timers';
import { computeSha256Hex } from '../artifact-manifest';
import { bootoutLaunchdJob, inspectLaunchdJob, reloadLaunchdJob } from '../launchd';
import type { LaunchdJobInspection } from '../launchd-inspect';
import {
  createDefaultLaunchdHostAdapter,
  type LaunchdHostAdapter,
  readLaunchdPlist,
} from '../launchd-plist';
import { type LaunchdPlistConfig, renderLaunchdPlist } from '../launchd-render';
import { accountHome } from './account-home';
import { MacosAppError } from './app-error';
import { uninstallMacosApp } from './app-install';
import type { MacosCommandRunner } from './runner';

const DEFAULT_READY_TIMEOUT_MS = 90_000;
const DEFAULT_EXIT_TIMEOUT_SECONDS = 25;
/** launchd kills the old process after its exit timeout; the unload is awaited a little longer. */
const UNLOAD_MARGIN_MS = 5_000;
const STABLE_MS = 2_000;
const START_TIMEOUT_MS = 15_000;
const RESTART_PAUSE_SECONDS = 2;
const PLIST_MODE = 0o600;
const OUTDATED_PAUSE_MS = 200;
/** A service that has been running answers at once; one that does not in this time hangs. */
const HEALTHY_WITHIN_MS = 10_000;
/** Where the definition keeps {@link MacosServiceOptions.installation}. */
const INSTALLATION_VARIABLE = 'STITCHKIT_SERVICE_INSTALLATION';

/** What another installation leaves to be known by. */
const DefinitionSchema = z.object({
  ProgramArguments: z.array(z.string()).optional(),
  EnvironmentVariables: z.record(z.string(), z.string()).optional(),
});

/** Options for {@link createMacosService}. */
export interface MacosServiceOptions {
  /** The launchd label, for example `com.example.home`. */
  readonly label: string;
  /** The signed app the program lives in; left out when the program is a file of its own. */
  readonly bundle?: {
    /** Absolute path of the installed app. */
    readonly path: string;
    readonly identifier: string;
    /**
     * Puts the app there: a call of `installMacosApp` with `running: 'leave'` for a released build,
     * or of `ensureSignedBundle` for a checkout. `state: 'current'` says nothing changed.
     */
    install(): Promise<{ readonly state: string }>;
  };
  readonly program:
    | {
        /** The file name in the `Contents/MacOS` of `bundle`. */
        readonly executable: string;
        readonly args?: readonly string[];
      }
    | {
        /** Absolute path of a signed program that needs no app around it. */
        readonly path: string;
        readonly args?: readonly string[];
        /**
         * Puts the program there; `state: 'current'` says nothing changed. Leave it out when
         * something else updates the program, and let `ready` answer `outdated` after that.
         */
        install?(): Promise<{ readonly state: string }>;
      };
  /**
   * Bundle identifier of the app whose name and icon macOS shows for the service in its settings,
   * signed by the same developer. The app may be installed later or never. Default: `bundle`.
   */
  readonly associatedApp?: string;
  readonly environment?: Readonly<Record<string, string>>;
  /**
   * Which installation this is, when several could have the same app path: two checkouts behind one
   * launcher, for example, named by their directories. It is kept in the definition, and every call
   * refuses the service of another one with `FOREIGN_OWNER`.
   */
  readonly installation?: string;
  /**
   * How macOS treats the process. Without it the service runs under light limits of processor and
   * disk use; `Interactive` lifts them, for a service that has to answer a person or a device in
   * time.
   */
  readonly processType?: NonNullable<LaunchdPlistConfig['processType']>;
  /** Absolute path. Default: the home directory. */
  readonly workingDirectory?: string;
  /** Absolute path of the file that gets the output of the program. */
  readonly logPath: string;
  /**
   * Resolves when the service answers: `current`, or `outdated` when the process runs another build
   * than the installed one, as after an edit in a checkout. A rejection, or no answer in
   * `readyTimeoutMs`, fails the call with `NOT_READY`.
   *
   * An `outdated` service is restarted by `install`, also when nothing else has changed. After a
   * start it is asked again until the new process answers. `pid` is the process launchd started, to
   * tell a stranger on the socket.
   */
  readonly ready: (
    signal: AbortSignal,
    service: { readonly pid: number | null },
  ) => Promise<'current' | 'outdated'>;
  /** Default 90 seconds. */
  readonly readyTimeoutMs?: number;
  /** Seconds the program may take to stop before launchd kills it. Default 25. */
  readonly exitTimeoutSeconds?: number;
  /** Absolute path of the home directory. Default: the one of the current user. */
  readonly homeDirectory?: string;
  readonly adapter?: LaunchdHostAdapter;
  readonly runner?: MacosCommandRunner;
}

/** What is known about the service without asking it. */
export interface MacosServiceStatus {
  /** launchd starts it when the user logs in. */
  readonly installed: boolean;
  readonly running: boolean;
  readonly pid: number | null;
  /** Why the last process ended, as launchd says it; `null` when launchd says nothing. */
  readonly lastExit: string | null;
  readonly plistPath: string;
  readonly logPath: string;
}

/** A launchd service of one user, returned by {@link createMacosService}. */
export interface MacosService {
  /**
   * Installs the app and the service, or updates them, and waits until it is ready. Nothing is
   * restarted when both are already as they should be and the service answers, unless `force`. One
   * that runs and does not answer for ten seconds is started again.
   */
  install(options?: {
    force?: boolean;
  }): Promise<
    MacosServiceStatus & { readonly action: 'installed' | 'updated' | 'unchanged' }
  >;
  /**
   * Stops the process if it runs, starts it from the same definition and waits until it is ready.
   */
  restart(): Promise<MacosServiceStatus>;
  /**
   * Stops the process and leaves the service installed: `restart` starts it again, and so does the
   * next login of the user.
   */
  stop(): Promise<MacosServiceStatus>;
  status(): Promise<MacosServiceStatus>;
  /**
   * Stops and removes the service; `app: 'remove'` takes the app of `bundle` away too. Logs, data
   * and a program that is a file of its own stay.
   * Answers `false` when there was no service. `owner: 'any'` also removes the service of another
   * installation, for one that is gone and cannot remove it itself.
   */
  uninstall(options?: {
    app?: 'keep' | 'remove';
    owner?: 'own' | 'any';
  }): Promise<boolean>;
}

function currentUid(): number {
  const uid = process.getuid?.();
  if (uid === undefined)
    throw new MacosAppError('INVALID_CONFIG', 'A launchd service needs a POSIX user');
  return uid;
}

interface ServiceProgram {
  readonly path: string;
  readonly args: readonly string[];
  /** Puts the program, or the app around it, in its place and says whether anything changed. */
  install(): Promise<{ readonly state: string }>;
}

function programOf({ bundle, program }: MacosServiceOptions): ServiceProgram {
  const invalid = (message: string) => new MacosAppError('INVALID_CONFIG', message);
  const { args = [] } = program;
  if ('executable' in program) {
    if (!bundle)
      throw invalid('program.executable is a file of `bundle`, which is not given');
    const directory = join(bundle.path, 'Contents', 'MacOS');
    const path = join(directory, program.executable);
    if (dirname(path) !== directory)
      throw invalid('program.executable must be a file name');
    return { path, args, install: () => bundle.install() };
  }
  const { path } = program;
  if (bundle) throw invalid('program.path has no app around it, so leave `bundle` out');
  if (!isAbsolute(path)) throw invalid('program.path must be absolute');
  return {
    path,
    args,
    async install() {
      const placed = (await program.install?.()) ?? { state: 'current' };
      // launchd would only say that the service did not start.
      await access(path, constants.X_OK).catch((cause) => {
        throw new MacosAppError(
          'NOT_INSTALLED',
          `There is no program to run at ${path}`,
          {
            cause,
          },
        );
      });
      return placed;
    },
  };
}

/** What launchd is told about the service. */
function definitionOf(
  options: MacosServiceOptions,
  program: ServiceProgram,
  { home, exitTimeoutSeconds }: { home: string; exitTimeoutSeconds: number },
): string {
  const { label, logPath } = options;
  const associatedApp = options.associatedApp ?? options.bundle?.identifier;
  return renderLaunchdPlist({
    label,
    programArguments: [program.path, ...program.args],
    workingDirectory: options.workingDirectory ?? home,
    environmentVariables: {
      HOME: home,
      ...options.environment,
      ...(options.installation !== undefined && {
        [INSTALLATION_VARIABLE]: options.installation,
      }),
    },
    keepAlive: true,
    runAtLoad: true,
    standardOutPath: logPath,
    standardErrorPath: logPath,
    throttleInterval: RESTART_PAUSE_SECONDS,
    exitTimeoutSec: exitTimeoutSeconds,
    ...(options.processType !== undefined && { processType: options.processType }),
    ...(associatedApp !== undefined && { associatedBundleIdentifiers: [associatedApp] }),
  });
}

/** Describes a service; nothing happens until one of its calls. */
export function createMacosService(options: MacosServiceOptions): MacosService {
  const { label, bundle, logPath } = options;
  const source = programOf(options);
  const program = source.path;
  const readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  assertTimerMs('createMacosService readyTimeoutMs', readyTimeoutMs);
  const exitTimeoutSeconds = options.exitTimeoutSeconds ?? DEFAULT_EXIT_TIMEOUT_SECONDS;
  const home = options.homeDirectory ?? homedir();
  const plistPath = join(home, 'Library', 'LaunchAgents', `${label}.plist`);
  const content = definitionOf(options, source, { home, exitTimeoutSeconds });
  const adapter = options.adapter ?? createDefaultLaunchdHostAdapter();
  const unloadTimeoutMs = exitTimeoutSeconds * 1_000 + UNLOAD_MARGIN_MS;
  assertTimerMs('createMacosService exitTimeoutSeconds in milliseconds', unloadTimeoutMs);

  const job = () => ({ label, uid: currentUid(), domain: 'auto' as const, adapter });

  /** launchd has one list of jobs for an account, whatever `HOME` says. */
  async function isForeignHome(): Promise<boolean> {
    if (options.adapter) return false;
    return resolve(await accountHome(options.runner ?? adapter)) !== resolve(home);
  }

  function foreign(owner: string, mine: string): never {
    throw new MacosAppError(
      'FOREIGN_OWNER',
      `The service ${label} already runs ${owner}, not ${mine}. Uninstall it there first.`,
      { owner },
    );
  }

  /** The job as launchd has it, refused when it belongs to another account's home. */
  async function anyJob(): Promise<LaunchdJobInspection> {
    if (await isForeignHome()) {
      throw new MacosAppError(
        'FOREIGN_HOME',
        `${home} is not the home directory of this account, so the service ${label} is not touched`,
      );
    }
    return inspectLaunchdJob(job());
  }

  /** The same, refused when another installation owns the label. */
  async function ownJob(): Promise<LaunchdJobInspection> {
    const loaded = await anyJob();
    // The definition also holds the job that waits for the next login.
    const plist = DefinitionSchema.safeParse(
      await readLaunchdPlist({ path: plistPath, adapter }),
    );
    const written = plist.success ? plist.data : undefined;
    const owner = loaded.program ?? written?.ProgramArguments?.[0];
    if (owner !== undefined && owner !== program) foreign(owner, program);
    const installation = written?.EnvironmentVariables?.[INSTALLATION_VARIABLE];
    // A definition from before the option was used names nobody and is taken over.
    if (installation !== undefined && installation !== options.installation)
      foreign(installation, options.installation ?? program);
    return loaded;
  }

  async function statusFrom(loaded: LaunchdJobInspection): Promise<MacosServiceStatus> {
    return {
      installed: (await adapter.inspectPath(plistPath)).kind === 'file',
      running: loaded.pid !== null,
      pid: loaded.pid,
      lastExit: loaded.lastTerminatingSignal ?? loaded.lastExitCodeRaw,
      plistPath,
      logPath,
    };
  }

  /** Whether the running process is of the installed build. */
  async function isCurrent(signal: AbortSignal): Promise<boolean> {
    const { pid } = await inspectLaunchdJob(job());
    return (await raceAbort(options.ready(signal, { pid }), signal)) !== 'outdated';
  }

  /** Whether a service that nobody has just started answers, and with the installed build. */
  async function isHealthy(): Promise<boolean> {
    const limitMs = Math.min(readyTimeoutMs, HEALTHY_WITHIN_MS);
    const hangs = () => new Error(`no answer within ${limitMs} ms`);
    // Why it does not answer is told by the start that follows, if that one fails too.
    return withSignalDeadline(limitMs, undefined, hangs, isCurrent).catch(() => false);
  }

  /** Waits until the process that was just started answers. */
  async function waitUntilReady(): Promise<void> {
    const timedOut = () => new Error(`no answer within ${readyTimeoutMs} ms`);
    try {
      await withSignalDeadline(readyTimeoutMs, undefined, timedOut, async (signal) => {
        // Until the old process has let go of the socket it may still answer.
        while (!(await isCurrent(signal))) await sleep(OUTDATED_PAUSE_MS, signal);
      });
    } catch (cause) {
      throw new MacosAppError(
        'NOT_READY',
        `The service ${label} started but is not ready: ${messageOf(cause)}. Its log: ${logPath}`,
        { cause },
      );
    }
  }

  async function start(definition: string): Promise<MacosServiceStatus> {
    await reloadLaunchdJob({
      ...job(),
      plistPath,
      content: definition,
      expectedProgram: program,
      mode: PLIST_MODE,
      bootoutSettleTimeoutMs: unloadTimeoutMs,
      startupTimeoutMs: START_TIMEOUT_MS,
      stabilityMs: STABLE_MS,
    });
    await waitUntilReady();
    return statusFrom(await inspectLaunchdJob(job()));
  }

  const notInstalled = () =>
    new MacosAppError(
      'NOT_INSTALLED',
      `The service ${label} is not installed: there is no ${plistPath}`,
    );

  return {
    async install({ force = false } = {}) {
      const before = await ownJob();
      const placed = await source.install();
      const standing = await adapter.readFile(plistPath);
      const same =
        standing !== null && computeSha256Hex(standing) === computeSha256Hex(content);
      const untouched =
        !force && placed.state === 'current' && same && before.pid !== null;
      if (untouched && (await isHealthy())) {
        return {
          action: 'unchanged',
          ...(await statusFrom(await inspectLaunchdJob(job()))),
        };
      }
      await mkdir(dirname(plistPath), { recursive: true });
      await mkdir(dirname(logPath), { recursive: true });
      const status = await start(content);
      return { action: standing === null ? 'installed' : 'updated', ...status };
    },

    async restart() {
      await ownJob();
      const standing = await adapter.readFile(plistPath);
      if (standing === null) throw notInstalled();
      return start(new TextDecoder().decode(standing));
    },

    async stop() {
      const loaded = await ownJob();
      if (!(await statusFrom(loaded)).installed) throw notInstalled();
      if (loaded.loaded)
        await bootoutLaunchdJob({ ...job(), settleTimeoutMs: unloadTimeoutMs });
      return statusFrom(await inspectLaunchdJob(job()));
    },

    status: async () => statusFrom(await ownJob()),

    async uninstall({ app = 'keep', owner = 'own' } = {}) {
      if (app === 'remove' && !bundle)
        throw new MacosAppError(
          'INVALID_CONFIG',
          `The service ${label} has no app to remove`,
        );
      // Another home without a definition never had a service here, so there is nothing to refuse.
      if ((await isForeignHome()) && (await adapter.readFile(plistPath)) === null)
        return false;
      const loaded = await (owner === 'any' ? anyJob() : ownJob());
      const { installed } = await statusFrom(loaded);
      if (loaded.loaded)
        await bootoutLaunchdJob({ ...job(), settleTimeoutMs: unloadTimeoutMs });
      if (installed) await adapter.removeFile(plistPath);
      if (app === 'remove' && bundle) {
        await uninstallMacosApp({
          bundlePath: bundle.path,
          bundleIdentifier: bundle.identifier,
          ...(options.runner && { runner: options.runner }),
        });
      }
      return loaded.loaded || installed;
    },
  };
}
