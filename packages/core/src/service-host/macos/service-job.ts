/** The launchd job of a service: whose it is, how it starts, and how it moves to a new place. */
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { raceAbort } from '../../internal/abort-race';
import { assertTimerMs, withSignalDeadline } from '../../internal/deadline';
import { messageOf } from '../../internal/error-message';
import { sleep } from '../../internal/timers';
import { bootoutLaunchdJob, inspectLaunchdJob, reloadLaunchdJob } from '../launchd';
import type { LaunchdJobInspection } from '../launchd-inspect';
import { createDefaultLaunchdHostAdapter, readLaunchdPlist } from '../launchd-plist';
import { accountHome } from './account-home';
import { MacosAppError } from './app-error';
import { definitionOf, INSTALLATION_VARIABLE, programOf } from './service-definition';
import type { MacosServiceOptions, MacosServiceStatus } from './service-options';
import { createServicePlaces, type EarlierPlace } from './service-place';

const DEFAULT_READY_TIMEOUT_MS = 90_000;
const DEFAULT_EXIT_TIMEOUT_SECONDS = 25;
/** launchd kills the old process after its exit timeout; the unload is awaited a little longer. */
const UNLOAD_MARGIN_MS = 5_000;
const STABLE_MS = 2_000;
const START_TIMEOUT_MS = 15_000;
const PLIST_MODE = 0o600;
const OUTDATED_PAUSE_MS = 200;
/** A service that has been running answers at once; one that does not in this time hangs. */
const HEALTHY_WITHIN_MS = 10_000;
/** What another installation leaves to be known by. */
const DefinitionSchema = z.object({
  ProgramArguments: z.array(z.string()).optional(),
  EnvironmentVariables: z.record(z.string(), z.string()).optional(),
});

function currentUid(): number {
  const uid = process.getuid?.();
  if (uid === undefined)
    throw new MacosAppError('INVALID_CONFIG', 'A launchd service needs a POSIX user');
  return uid;
}

/** The job of one service. Nothing happens until one of its calls. */
export function createServiceJob(options: MacosServiceOptions) {
  const { label, bundle, logPath, movedFrom = [] } = options;
  const home = options.homeDirectory ?? homedir();
  const source = programOf(options, home);
  const { path: program, app } = source;
  if (movedFrom.length > 0 && !bundle)
    throw new MacosAppError('INVALID_CONFIG', 'movedFrom is for a service with `bundle`');
  if (!movedFrom.every(isAbsolute))
    throw new MacosAppError('INVALID_CONFIG', 'movedFrom holds absolute paths');
  const readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  assertTimerMs('createMacosService readyTimeoutMs', readyTimeoutMs);
  const exitTimeoutSeconds = options.exitTimeoutSeconds ?? DEFAULT_EXIT_TIMEOUT_SECONDS;
  const plistPath = join(home, 'Library', 'LaunchAgents', `${label}.plist`);
  const content = definitionOf(options, source, { home, exitTimeoutSeconds });
  const adapter = options.adapter ?? createDefaultLaunchdHostAdapter();
  const runner = options.runner ?? adapter;
  const places =
    bundle && app
      ? createServicePlaces({
          app,
          identifier: bundle.identifier,
          teamIdentifier: async () =>
            typeof bundle.teamIdentifier === 'string'
              ? bundle.teamIdentifier
              : bundle.teamIdentifier(),
          movedFrom,
          home,
          plistPath,
          runner,
        })
      : undefined;
  const unloadTimeoutMs = exitTimeoutSeconds * 1_000 + UNLOAD_MARGIN_MS;
  assertTimerMs('createMacosService exitTimeoutSeconds in milliseconds', unloadTimeoutMs);

  const job = () => ({ label, uid: currentUid(), domain: 'auto' as const, adapter });

  /** launchd has one list of jobs for an account, whatever `HOME` says. */
  async function isForeignHome(): Promise<boolean> {
    if (options.adapter) return false;
    return resolve(await accountHome(runner)) !== resolve(home);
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

  /** The same, refused when another installation owns the label; an earlier place is our own. */
  async function ownJob(): Promise<{
    loaded: LaunchdJobInspection;
    earlier: EarlierPlace | undefined;
  }> {
    const loaded = await anyJob();
    // The definition also holds the job that waits for the next login.
    const plist = DefinitionSchema.safeParse(
      await readLaunchdPlist({ path: plistPath, adapter }),
    );
    const written = plist.success ? plist.data : undefined;
    const owner = loaded.program ?? written?.ProgramArguments?.[0];
    const earlier =
      owner === undefined || owner === program ? undefined : await places?.earlier(owner);
    if (owner !== undefined && owner !== program && !earlier) foreign(owner, program);
    const installation = written?.EnvironmentVariables?.[INSTALLATION_VARIABLE];
    // A definition from before the option was used names nobody and is taken over.
    if (installation !== undefined && installation !== options.installation)
      foreign(installation, options.installation ?? program);
    return { loaded, earlier };
  }

  async function statusFrom(
    loaded: LaunchdJobInspection,
    movePending = false,
  ): Promise<MacosServiceStatus> {
    return {
      installed: (await adapter.inspectPath(plistPath)).kind === 'file',
      running: loaded.pid !== null,
      pid: loaded.pid,
      lastExit: loaded.lastTerminatingSignal ?? loaded.lastExitCodeRaw,
      plistPath,
      logPath,
      movePending,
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

  const load = (definition: string, expectedProgram: string, mode = PLIST_MODE) =>
    reloadLaunchdJob({
      ...job(),
      plistPath,
      content: definition,
      expectedProgram,
      mode,
      bootoutSettleTimeoutMs: unloadTimeoutMs,
      startupTimeoutMs: START_TIMEOUT_MS,
      stabilityMs: STABLE_MS,
    });
  const unload = () => bootoutLaunchdJob({ ...job(), settleTimeoutMs: unloadTimeoutMs });

  async function start(
    definition: string,
    earlier?: EarlierPlace,
  ): Promise<MacosServiceStatus> {
    await load(definition, earlier?.program ?? program);
    await waitUntilReady();
    return statusFrom(await inspectLaunchdJob(job()), earlier !== undefined);
  }

  /** Starts the service at its new place, or leaves it at the earlier one as it was. */
  async function move(
    earlier: EarlierPlace,
    before: LaunchdJobInspection,
    hadApp: boolean,
  ): Promise<MacosServiceStatus> {
    const standing = await adapter.readFile(plistPath);
    const place = await adapter.inspectPath(plistPath);
    const mode = place.kind === 'file' ? place.mode : PLIST_MODE;
    try {
      return await start(content);
    } catch (cause) {
      const outcome = await goBack().then(
        () => 'The earlier service is in its place again.',
        (error: unknown) =>
          `The earlier service could not be put back: ${messageOf(error)}`,
      );
      throw new MacosAppError(
        'NOT_READY',
        `The service ${label} did not move to ${app}: ${messageOf(cause)}. ${outcome}`,
        { cause },
      );
    }

    async function goBack(): Promise<void> {
      const now = await inspectLaunchdJob(job());
      if (standing === null) throw new Error(`${plistPath} was not there`);
      if (!before.loaded) {
        if (now.loaded) await unload();
        await adapter.writeFileAtomic(plistPath, standing, { mode });
      } else if (now.program !== earlier.program || now.pid === null)
        await load(new TextDecoder().decode(standing), earlier.program, mode);
      if (app && !hadApp) await places?.removeApp(app);
    }
  }

  return {
    ...{ app, content, plistPath, source, adapter, runner, places },
    ...{ anyJob, isForeignHome, isHealthy, move, ownJob, start, statusFrom, unload },
    /** What launchd says now, when whose job it is has been asked. */
    current: async () => statusFrom(await inspectLaunchdJob(job())),
  };
}
