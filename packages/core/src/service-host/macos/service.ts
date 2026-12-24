/**
 * A service that launchd keeps running for one user or for the machine, with its program inside a signed app, outside
 * it, or alone: one call installs it, one restarts it, one stops it, one reads it and one removes
 * it.
 */
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { computeSha256Hex } from '../artifact-manifest';
import { MacosAppError } from './app-error';
import { registerBundle } from './launch-services';
import { macosPathExists } from './runner';
import { createServiceJob } from './service-job';
import type { MacosService, MacosServiceOptions } from './service-options';
import { childrenOf, findRegisteredApps, runsStandingBuild } from './service-place';
import { type ServiceMachine, thisMachine } from './service-scope';

/** Describes a service; nothing happens until one of its calls. */
export function createMacosService(options: MacosServiceOptions): MacosService {
  return createServiceOn(thisMachine(), options);
}

/** The same on another machine, for its test. */
export function createServiceOn(
  machine: ServiceMachine,
  options: MacosServiceOptions,
): MacosService {
  const { label, bundle, logPath } = options;
  const job = createServiceJob(options, machine);
  const { app, content, plistPath, scope, source, adapter, runner, places } = job;

  const notInstalled = () =>
    new MacosAppError(
      'NOT_INSTALLED',
      `The service ${label} is not installed: there is no ${plistPath}`,
    );

  /** Another service may have updated the app they share, and an updater the program. */
  async function runsWhatStands(pid: number): Promise<boolean> {
    if (!(await runsStandingBuild(pid, app ?? source.path, runner))) return false;
    if (source.launched === undefined) return true;
    for (const child of await childrenOf(pid, runner))
      if (!(await runsStandingBuild(child, source.launched, runner))) return false;
    return true;
  }

  return {
    async install({ force = false } = {}) {
      await scope.assertMayChange();
      const { loaded: before, earlier } = await job.ownJob();
      const hadApp = app !== undefined && (await macosPathExists(app));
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
      const untouched =
        !force && !earlier && placed.state === 'current' && same && before.pid !== null;
      if (
        untouched &&
        (await runsWhatStands(before.pid ?? 0)) &&
        (await job.isHealthy())
      ) {
        await places?.removeEarlierApps(undefined);
        return {
          action: 'unchanged',
          ...(await job.current()),
        };
      }
      await mkdir(dirname(plistPath), { recursive: true });
      await mkdir(dirname(logPath), { recursive: true });
      const status = await (earlier
        ? job.move(earlier, before, hadApp)
        : job.start(content));
      await places?.removeEarlierApps(earlier);
      return { action: standing === null ? 'installed' : 'updated', ...status };
    },

    async restart() {
      await scope.assertMayChange();
      const { earlier } = await job.ownJob();
      const standing = await adapter.readFile(plistPath);
      if (standing === null) throw notInstalled();
      return job.start(new TextDecoder().decode(standing), earlier);
    },

    async stop() {
      await scope.assertMayChange();
      const { loaded, earlier } = await job.ownJob();
      if (!(await job.statusFrom(loaded)).installed) throw notInstalled();
      if (loaded.loaded) await job.unload();
      return { ...(await job.current()), movePending: earlier !== undefined };
    },

    async status() {
      const { loaded, earlier } = await job.ownJob();
      return job.statusFrom(loaded, earlier !== undefined);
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
      // Another home without a definition never had a service here, so there is nothing to refuse.
      if ((await job.isForeignHome()) && (await adapter.readFile(plistPath)) === null)
        return false;
      const { loaded, earlier } =
        owner === 'any'
          ? { loaded: await job.anyJob(), earlier: undefined }
          : await job.ownJob();
      const { installed } = await job.statusFrom(loaded);
      if (loaded.loaded) await job.unload();
      if (installed) await adapter.removeFile(plistPath);
      if (remove === 'remove' && app) {
        await places?.removeApp(app);
        await places?.removeEarlierApps(earlier);
      }
      return loaded.loaded || installed;
    },
  };
}
