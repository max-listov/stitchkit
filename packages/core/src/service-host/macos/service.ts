/**
 * A service that launchd keeps running, or starts from time to time, for one user or for the machine, with its program inside a signed app, outside
 * it, or alone: one call installs it, one restarts it, one stops it, one reads it and one removes
 * it.
 */
import { computeSha256Hex } from '../artifact-manifest';
import type { KeptFiles } from '../kept-files';
import type { LaunchdJobInspection } from '../launchd-inspect';
import { MacosAppError } from './app-error';
import { registerBundle } from './launch-services';
import { macosPathExists } from './runner';
import { createServiceJob } from './service-job';
import { forgetKeptApp, keepBuild } from './service-kept';
import type {
  AnyMacosServiceOptions,
  MacosScheduledServiceOptions,
  MacosService,
  MacosServiceOptions,
} from './service-options';
import {
  childrenOf,
  type EarlierPlace,
  findRegisteredApps,
  runsStandingBuild,
} from './service-place';
import { type ServiceMachine, thisMachine } from './service-scope';
import type { FormerService } from './service-way-back';

/**
 * Whether a process runs what stands at its place now: another service may have updated the app they
 * share, and an updater the program that the launcher started.
 */
async function runsWhatStands(
  pid: number,
  { app, source, runner }: ReturnType<typeof createServiceJob>,
): Promise<boolean> {
  if (!(await runsStandingBuild(pid, app ?? source.path, runner))) return false;
  if (source.launched === undefined) return true;
  for (const child of await childrenOf(pid, runner))
    if (!(await runsStandingBuild(child, source.launched, runner))) return false;
  return true;
}

/** Describes a service; nothing happens until one of its calls. */
export function createMacosService(
  options: MacosServiceOptions | MacosScheduledServiceOptions,
): MacosService {
  return createServiceOn(thisMachine(), options);
}

/** The same on another machine, for its test. */
export function createServiceOn(
  machine: ServiceMachine,
  options: AnyMacosServiceOptions,
): MacosService {
  const { label, bundle } = options;
  const job = createServiceJob(options, machine);
  const { app, content, plistPath, scope, source, adapter, runner, places } = job;
  const { hasNothingHere } = job;

  const notInstalled = () =>
    new MacosAppError(
      'NOT_INSTALLED',
      `The service ${label} is not installed: there is no ${plistPath}`,
    );

  async function installOver({
    loaded,
    earlier,
    former,
    kept,
    force,
    keepStopped,
  }: {
    loaded: LaunchdJobInspection;
    earlier: EarlierPlace | undefined;
    former: FormerService | undefined;
    kept: KeptFiles | undefined;
    force: boolean;
    keepStopped: boolean;
  }): Promise<Awaited<ReturnType<MacosService['install']>>> {
    const placed = await source.install();
    const { launched } = source;
    await scope.assertClosed([
      app ?? source.path,
      ...(launched === undefined ? [] : [launched]),
    ]);
    // Also when nothing changed: without it macOS does not know the app in a hidden directory.
    // What it knows is kept for each user, and root is nobody who looks at it.
    if (app && options.runAs === undefined)
      await registerBundle({
        bundlePath: app,
        ...(options.runner && { runner }),
      });
    const standing = await adapter.readFile(plistPath);
    const same =
      standing !== null && computeSha256Hex(standing) === computeSha256Hex(content);
    const removeFormer = async () => {
      await kept?.forget();
      await source.programs?.removeOthers();
      await places?.removeEarlierApps(earlier);
    };
    if (keepStopped && (await job.isStopped(loaded, standing !== null))) {
      const isRight = !force && !earlier && placed.state === 'current' && same;
      await scope.prepare();
      // launchd reads it at the next login or start of the machine.
      if (!same)
        await adapter.writeFileAtomic(plistPath, content, { mode: scope.plistMode });
      await removeFormer();
      return { action: isRight ? 'unchanged' : 'updated', ...(await job.current()) };
    }
    const untouched = !force && !earlier && placed.state === 'current' && same;
    // The next run of a schedule takes what stands there.
    const isRight =
      untouched &&
      (job.isScheduled
        ? loaded.loaded
        : loaded.pid !== null && (await runsWhatStands(loaded.pid, job)));
    if (isRight && (await job.isHealthy())) {
      await places?.removeEarlierApps(undefined);
      await job.settled();
      return { action: 'unchanged', ...(await job.current()) };
    }
    await scope.prepare();
    const started = await job.replace(content, former, kept);
    await removeFormer();
    return { action: standing === null ? 'installed' : 'updated', ...started };
  }

  /** Does what replaces the build of the service, and puts that build back when it fails. */
  async function withWayBack<Result>(
    former: FormerService | undefined,
    replaced: { readonly app: string | undefined; readonly files: readonly string[] },
    change: (kept: KeptFiles | undefined) => Promise<Result>,
  ): Promise<Result> {
    const removeApp = async (path: string) => places?.removeApp(path);
    const kept =
      former &&
      (await keepBuild({
        ...replaced,
        options,
        source,
        removeApp,
        runner,
      }));
    try {
      return await change(kept);
    } catch (error) {
      await kept?.restore();
      throw error;
    } finally {
      await kept?.forget();
    }
  }

  return {
    async install({ force = false, keepStopped = false } = {}) {
      await scope.assertMayChange();
      const { loaded, earlier } = await job.ownJob();
      const former = await job.former(loaded, earlier);
      return withWayBack(former, { app, files: source.replaced }, (kept) =>
        installOver({ loaded, earlier, former, kept, force, keepStopped }),
      );
    },

    async restart() {
      await scope.assertMayChange();
      const { loaded, earlier } = await job.ownJob();
      const former = await job.former(loaded, earlier);
      if (!former) throw notInstalled();
      const definition = new TextDecoder().decode(former.definition);
      if (earlier) return job.start(definition, earlier);
      return withWayBack(former, { app: undefined, files: [] }, async (kept) => {
        await source.link?.();
        return job.replace(definition, former, kept);
      });
    },

    async stop() {
      await scope.assertMayChange();
      const { loaded, earlier } = await job.ownJob();
      if (!(await job.statusFrom(loaded)).installed) throw notInstalled();
      if (loaded.loaded) await job.unload();
      await job.settled();
      return { ...(await job.current()), movePending: earlier !== undefined };
    },

    async status() {
      if (await hasNothingHere()) return job.absent;
      const { loaded, earlier } = await job.ownJob();
      return job.statusFrom(loaded, earlier !== undefined);
    },

    async owns(pid) {
      if (await hasNothingHere()) return false;
      return job.owns((await job.ownJob()).loaded, pid);
    },

    async isCurrent() {
      if (await hasNothingHere()) return false;
      const { loaded, earlier } = await job.ownJob();
      if (earlier || !(job.isScheduled ? loaded.loaded : loaded.pid !== null))
        return false;
      // The running program stays under its names when something replaces the one they were made of.
      if (source.isNamed && !(await source.isNamed())) return false;
      return job.isScheduled || runsWhatStands(loaded.pid ?? 0, job);
    },

    async app() {
      if (!bundle || !app)
        throw new MacosAppError('INVALID_CONFIG', `The service ${label} has no app`);
      const known = await findRegisteredApps({
        bundleIdentifier: bundle.identifier,
        runner,
      });
      return {
        path: app,
        installed: await macosPathExists(app),
        registered: known.includes(app),
        copies: known.filter((path) => path !== app),
      };
    },

    async uninstall({ app: remove = 'keep', owner = 'own' } = {}) {
      if (remove === 'remove' && !bundle)
        throw new MacosAppError(
          'INVALID_CONFIG',
          `The service ${label} has no app to remove`,
        );
      await scope.assertMayChange();
      if (await hasNothingHere()) return false;
      const { loaded, earlier } =
        owner === 'any'
          ? { loaded: await job.anyJob(), earlier: undefined }
          : await job.ownJob();
      const { installed } = await job.statusFrom(loaded);
      if (loaded.loaded) await job.unload();
      await job.settled();
      if (installed) await adapter.removeFile(plistPath);
      await source.programs?.removeAll();
      if (app) await forgetKeptApp(app, label);
      if (remove === 'remove' && app) {
        await places?.removeApp(app);
        await places?.removeEarlierApps(earlier);
      }
      return loaded.loaded || installed;
    },
  };
}
