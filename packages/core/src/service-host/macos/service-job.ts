/** The launchd job of a service: whose it is, how it starts, and how it moves to a new place. */
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { assertTimerMs } from '../../internal/deadline';
import { messageOf } from '../../internal/error-message';
import { bootoutLaunchdJob, inspectLaunchdJob, reloadLaunchdJob } from '../launchd';
import type { LaunchdJobInspection } from '../launchd-inspect';
import { createDefaultLaunchdHostAdapter, readLaunchdPlist } from '../launchd-plist';
import { LaunchdJobError } from '../launchd-render';
import { createServiceChange } from '../service-change';
import { createServiceReadiness } from '../service-readiness';
import { MacosAppError } from './app-error';
import { definitionOf, INSTALLATION_VARIABLE, programOf } from './service-definition';
import type {
  AnyMacosServiceOptions,
  MacosServiceOptions,
  MacosServiceStatus,
} from './service-options';
import { childrenOf, createServicePlaces, type EarlierPlace } from './service-place';
import { isScheduled, loadScheduled, modeOf } from './service-schedule';
import { type ServiceMachine, scopeOf, thisMachine } from './service-scope';
import { createWayBack, IN_ITS_PLACE } from './service-way-back';
import { ownTeamIdentifier } from './signature';

const DEFAULT_READY_TIMEOUT_MS = 90_000;
const DEFAULT_EXIT_TIMEOUT_SECONDS = 25;
/** launchd kills the old process after its exit timeout; the unload is awaited a little longer. */
const UNLOAD_MARGIN_MS = 5_000;
const STABLE_MS = 2_000;
const START_TIMEOUT_MS = 15_000;
/** What launchd says of a program that ends as soon as it starts. */
const ENDED_AT_ONCE = new Set<string>(['UNSTABLE_CANDIDATE', 'START_TIMEOUT']);
/** What another installation leaves to be known by. */
const DefinitionSchema = z.object({
  ProgramArguments: z.array(z.string()).optional(),
  EnvironmentVariables: z.record(z.string(), z.string()).optional(),
});

function parseMovedFrom(
  movedFrom: NonNullable<MacosServiceOptions['movedFrom']>,
  hasBundle: boolean,
) {
  if (movedFrom.length > 0 && !hasBundle)
    throw new MacosAppError('INVALID_CONFIG', 'movedFrom is for a service with `bundle`');
  const earlierPrograms = movedFrom.map((from) =>
    typeof from === 'string' ? { path: from } : from,
  );
  if (!earlierPrograms.every(({ path }) => isAbsolute(path)))
    throw new MacosAppError('INVALID_CONFIG', 'movedFrom holds absolute paths');
  return earlierPrograms;
}

/** The places the app of the service stands in now and stood in before; none without an app. */
function placesOf(
  { bundle, movedFrom = [] }: AnyMacosServiceOptions,
  {
    app,
    ...at
  }: Pick<Parameters<typeof createServicePlaces>[0], 'home' | 'plistPath' | 'runner'> & {
    readonly app: string | undefined;
  },
) {
  const earlierPrograms = parseMovedFrom(movedFrom, bundle !== undefined);
  if (!bundle || !app) return undefined;
  return createServicePlaces({
    ...{ ...at, app, identifier: bundle.identifier, movedFrom: earlierPrograms },
    teamIdentifier: async () =>
      typeof bundle.teamIdentifier === 'function'
        ? bundle.teamIdentifier()
        : (bundle.teamIdentifier ?? ownTeamIdentifier(at.runner)),
  });
}

/** Asks the service whether it is ready. One with a schedule has nobody to ask: it is as it should be once launchd has it. */
function readinessOf(
  mode: ReturnType<typeof modeOf>,
  service: Pick<Parameters<typeof createServiceReadiness>[0], 'inspect' | 'owns'> &
    Pick<MacosServiceOptions, 'label' | 'logPath'>,
): ReturnType<typeof createServiceReadiness> {
  if (mode.schedule)
    return {
      backAgain: async () => IN_ITS_PLACE,
      isHealthy: async () => true,
      waitUntilReady: async () => undefined,
    };
  const { label, logPath, ...asked } = service;
  const { ready, readyTimeoutMs = DEFAULT_READY_TIMEOUT_MS } = mode;
  assertTimerMs('createMacosService readyTimeoutMs', readyTimeoutMs);
  return createServiceReadiness({
    ...{ ...asked, ready, readyTimeoutMs },
    notReady: (why, cause) =>
      new MacosAppError(
        'NOT_READY',
        `The service ${label} started but is not ready: ${why}. Its log: ${logPath}`,
        { cause },
      ),
  });
}

/** The job of one service. Nothing happens until one of its calls. */
export function createServiceJob(
  options: AnyMacosServiceOptions,
  machine: ServiceMachine = thisMachine(),
) {
  const { label, logPath } = options;
  const adapter = options.adapter ?? createDefaultLaunchdHostAdapter();
  const runner = options.runner ?? adapter;
  const scope = scopeOf(options, runner, machine);
  const { home, plistPath, isForeignHome } = scope;
  const source = programOf(options, home, runner, machine.root);
  const { path: program, app } = source;
  const mode = modeOf(options);
  const exitTimeoutSeconds = options.exitTimeoutSeconds ?? DEFAULT_EXIT_TIMEOUT_SECONDS;
  const content = definitionOf(options, source, { home, exitTimeoutSeconds });
  const places = placesOf(options, { app, home, plistPath, runner });
  const unloadTimeoutMs = exitTimeoutSeconds * 1_000 + UNLOAD_MARGIN_MS;
  assertTimerMs('createMacosService exitTimeoutSeconds in milliseconds', unloadTimeoutMs);

  const job = () => ({ label, ...scope.target, adapter });
  const change = createServiceChange({ adapter, definitionPath: plistPath, runner });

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
    const { earlierInstallations = [] } = options;
    // A definition from before the option was used names nobody and is taken over.
    if (
      installation !== undefined &&
      installation !== options.installation &&
      earlierInstallations !== 'any' &&
      !earlierInstallations.includes(installation)
    )
      foreign(installation, options.installation ?? program);
    return { loaded, earlier };
  }

  /** Another home without a definition never had a service, so a question about it has an answer. */
  const hasNothingHere = async () =>
    (await isForeignHome()) && (await adapter.readFile(plistPath)) === null;

  const absent: MacosServiceStatus = {
    ...{ installed: false, running: false, stopped: false, pid: null, lastExit: null },
    ...{ plistPath, logPath, movePending: false, unfinished: false },
  };

  /** One rule for owner-stopped across `status().stopped`, `keepStopped`, and `servicePart`. */
  const isStopped = async (
    loaded: Pick<LaunchdJobInspection, 'loaded'>,
    installed: boolean,
  ): Promise<boolean> => installed && !loaded.loaded && !(await change.isCutOff());

  async function statusFrom(
    loaded: LaunchdJobInspection,
    movePending = false,
  ): Promise<MacosServiceStatus> {
    const installed = (await adapter.inspectPath(plistPath)).kind === 'file';
    const cutOff = await change.isCutOff();
    return {
      installed,
      running: loaded.pid !== null,
      stopped: installed && !loaded.loaded && !cutOff,
      pid: loaded.pid,
      lastExit: loaded.lastTerminatingSignal ?? loaded.lastExitCodeRaw,
      plistPath,
      logPath,
      movePending,
      unfinished: cutOff && !(await isUp(loaded)),
    };
  }

  /** Whether a process is the one launchd started, or one that it started itself. */
  async function owns({ pid: started }: Pick<LaunchdJobInspection, 'pid'>, pid: number) {
    if (started === null || started === pid) return started === pid;
    return (await childrenOf(started, runner)).includes(pid);
  }

  const { backAgain, isHealthy, waitUntilReady } = readinessOf(mode, {
    ...{ label, logPath, owns },
    inspect: () => inspectLaunchdJob(job()),
  });

  /** launchd has what it should have: a process, or a job that waits for its time. */
  const isUp = async ({ loaded, pid }: LaunchdJobInspection): Promise<boolean> => {
    if (pid !== null || !loaded) return loaded;
    const definition = await adapter.readFile(plistPath);
    return definition !== null && isScheduled(new TextDecoder().decode(definition));
  };

  /** By what the definition says, which may be the one of the service from before. */
  const load = async (
    content: string,
    expectedProgram: string,
    mode = scope.plistMode,
  ): Promise<void> => {
    const start = isScheduled(content) ? loadScheduled : reloadLaunchdJob;
    await start({
      ...{ ...job(), plistPath, content, expectedProgram, mode },
      bootoutSettleTimeoutMs: unloadTimeoutMs,
      ...{ startupTimeoutMs: START_TIMEOUT_MS, stabilityMs: STABLE_MS },
    });
  };
  const unload = () => bootoutLaunchdJob({ ...job(), settleTimeoutMs: unloadTimeoutMs });

  async function start(
    definition: string,
    earlier?: EarlierPlace,
  ): Promise<MacosServiceStatus> {
    try {
      await load(definition, earlier?.program ?? program);
    } catch (cause) {
      if (!(cause instanceof LaunchdJobError) || !ENDED_AT_ONCE.has(cause.code))
        throw cause;
      throw new MacosAppError(
        'NOT_READY',
        `The service ${label} does not stay running: ${messageOf(cause)}. Its log: ${logPath}`,
        { cause },
      );
    }
    await waitUntilReady();
    return statusFrom(await inspectLaunchdJob(job()), earlier !== undefined);
  }

  const wayBack = createWayBack({
    ...{ adapter, app, backAgain, job, label, load, logPath, plistPath, program },
    ...{ start, unload },
    plistMode: scope.plistMode,
  });

  return {
    ...{ app, content, plistPath, scope, source, adapter, runner, places },
    ...{ absent, anyJob, hasNothingHere, isHealthy, ownJob, owns },
    ...{ statusFrom, unload, former: wayBack.former, settled: change.forget },
    isCutOff: change.isCutOff,
    isScheduled: mode.schedule !== undefined,
    isStopped,
    /** Starts it as `definition` says, from an earlier place or this one. */
    start: (definition: string, earlier: EarlierPlace) =>
      change.during(
        () => start(definition, earlier),
        async () => isUp(await inspectLaunchdJob(job())),
      ),
    /** The same, and the service from before when that fails. */
    replace: (...[definition, before, kept]: Parameters<typeof wayBack.replace>) =>
      change.during(
        () => wayBack.replace(definition, before, kept),
        async (wasCutOff) => {
          const now = await inspectLaunchdJob(job());
          const wasStopped = before?.job.loaded === false && !wasCutOff;
          return (await isUp(now)) || (wasStopped && !now.loaded);
        },
      ),
    /** What launchd says now, when whose job it is has been asked. */
    current: async () => statusFrom(await inspectLaunchdJob(job())),
  };
}
