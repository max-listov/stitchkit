/**
 * Keeps the installed app the same as a checkout while somebody works on it.
 *
 * The app is then a small program that holds a library with all of the app in it. Every edit is
 * compiled into a new library, which the running app loads beside the one it has; the new build takes
 * the window over. So any edit arrives, not only new function bodies, and the process stays.
 *
 * The hardened runtime stays on: macOS loads only what the developer of the app has signed.
 */
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { raceAbort } from '../../../internal/abort-race';
import { serializeCanonicalJson } from '../../../internal/canonical-json';
import { errnoOf } from '../../../internal/errno';
import { messageOf } from '../../../internal/error-message';
import { sleep } from '../../../internal/timers';
import { computeSha256Hex } from '../../artifact-manifest';
import {
  type BuildMacosAppOptions,
  buildMacosApp,
  defaultExecutableName,
} from '../app-build';
import { PLUTIL_PATH } from '../app-command';
import { MacosAppError } from '../app-error';
import { filesOfExtensions } from '../app-extension';
import { inspectMacosApp, installMacosApp } from '../app-install';
import type { MacosBundleSwapAdapter } from '../bundle-swap-adapter';
import { resolveSigningIdentity } from '../codesign';
import { createDefaultMacosCommandRunner, type MacosCommandRunner } from '../runner';
import {
  compilerCacheIn,
  compileSwift,
  DEFAULT_MINIMUM_SYSTEM,
  type MacosSwiftProgram,
} from '../swift-program';
import { signLibrary } from './process';
import { watchSources } from './watch';

/** Where the host finds the folder with the builds, in the `Info.plist` of the app. */
const FOLDER_KEY = 'StitchLiveFolder';
/** The build the app has inside, for the time when the folder is gone. */
const OWN_LIBRARY = 'StitchLiveApp.dylib';
const LIVE_FLAG = ['-emit-library', '-D', 'STITCH_LIVE_APP'];
/** The app waits for the end of a word or of a sheet. After this only the caller stops waiting. */
const PATIENCE_MS = 60_000;
const ANSWER_POLL_MS = 50;
/** Older builds are not loaded again. */
const KEPT_LIBRARIES = 3;

/** The installed app: what `buildMacosApp` takes for it, with Swift sources. */
export interface MacosInstalledApp
  extends Omit<BuildMacosAppOptions, 'outputDirectory' | 'program' | 'runner'> {
  readonly program: Omit<MacosSwiftProgram, 'architectures' | 'configuration'>;
}

/** What happened to an edit. */
export type MacosInstalledLiveEvent =
  /** All of the app is compiled, which takes minutes where the build first waits for its turn. */
  | { readonly kind: 'building' }
  /** The installed app was replaced by its live form, or started again, and shows the edit. */
  | { readonly kind: 'started'; readonly reason: string; readonly ms: number }
  /** The running app shows the edit. `ms` is all of it, `compileMs` the part of the compiler. */
  | { readonly kind: 'shown'; readonly compileMs: number; readonly ms: number }
  /** The build is ready, and the app takes it later, or the one after it; `reason` says why. */
  | { readonly kind: 'waiting'; readonly reason: string }
  /** The build failed or was refused. The app goes on with the one before. */
  | { readonly kind: 'failed'; readonly message: string };

/** Options for {@link keepMacosAppLive}. */
export interface KeepMacosAppLiveOptions {
  /** Describes the app as a release has it; asked again after every edit. */
  readonly app: () => MacosInstalledApp | Promise<MacosInstalledApp>;
  /** `macosInstalledLiveSources()` of `stitchkit-macos`. */
  readonly live: { readonly host: readonly string[]; readonly app: readonly string[] };
  /** Absolute path of the installed app. */
  readonly bundlePath: string;
  /** Absolute directory for the builds, kept from one time to the next. End it in `.noindex`. */
  readonly workDirectory: string;
  /** Arguments with which the app starts without its window, as for `installMacosApp`. */
  readonly quietArgs?: readonly string[];
  /**
   * Arguments with which it opens its window behind the others, as for `installMacosApp`. With them the first start stays
   * behind as well: the app comes to the front only when it was there.
   */
  readonly behindArgs?: readonly string[];
  /** Brings the app up to date once and answers, without waiting for edits. */
  readonly once?: boolean;
  readonly onEvent?: (event: MacosInstalledLiveEvent) => void;
  /** Ends the call. The app goes on as it is. */
  readonly signal?: AbortSignal;
  readonly adapter?: Partial<MacosBundleSwapAdapter>;
  readonly runner?: MacosCommandRunner;
}

async function textOf(path: string): Promise<string> {
  return readFile(path, 'utf8').catch((error: unknown) => {
    if (errnoOf(error) === 'ENOENT') return '';
    throw error;
  });
}

/**
 * Puts every edit of the sources into the installed app, until `signal` ends it. An ordinary
 * `installMacosApp` puts the ordinary app back.
 */
export async function keepMacosAppLive(options: KeepMacosAppLiveOptions): Promise<void> {
  const { bundlePath, workDirectory, live, signal, onEvent = () => undefined } = options;
  if (!workDirectory.startsWith('/'))
    throw new MacosAppError('INVALID_CONFIG', 'workDirectory must be an absolute path');
  if (live.host.length === 0 || live.app.length === 0)
    throw new MacosAppError(
      'INVALID_CONFIG',
      'live needs macosInstalledLiveSources() of stitchkit-macos',
    );
  const runner = options.runner ?? createDefaultMacosCommandRunner();
  /** The app looks at this folder, so nothing else is written into it. */
  const folder = join(workDirectory, 'installed');
  const libraries = join(workDirectory, 'libraries');
  const work = join(workDirectory, 'work');
  for (const path of [folder, libraries, work]) await mkdir(path, { recursive: true });
  let identity: string | undefined;
  /** The app ended while it took a build, so the next one starts it. */
  let hasEnded = false;
  let wanted = Promise.withResolvers<void>();

  /** The app must never see half a file. */
  async function put(name: string, text: string): Promise<void> {
    await writeFile(join(work, name), text);
    await rename(join(work, name), join(folder, name));
  }

  async function compile(app: MacosInstalledApp): Promise<string> {
    const moduleName = app.executableName ?? defaultExecutableName(app);
    const built = join(work, `${moduleName}.dylib`);
    const { program, minimumSystemVersion = DEFAULT_MINIMUM_SYSTEM } = app;
    await compileSwift({
      program: {
        ...program,
        sources: [...program.sources, ...live.app],
        configuration: 'debug',
        flags: [...(program.flags ?? []), ...LIVE_FLAG],
      },
      ...{ moduleName, minimumSystem: minimumSystemVersion, work, output: built },
      cache: compilerCacheIn(workDirectory),
      runner: options.runner,
      isWatched: true,
      onLargeBuild: () => onEvent({ kind: 'building' }),
    });
    // macOS takes a path that it has loaded for the same library, so every build has its own.
    const library = join(libraries, `${Date.now()}.dylib`);
    await copyFile(built, library);
    identity ??= app.signing?.identity ?? (await resolveSigningIdentity({ runner }));
    await signLibrary(runner, identity, library);
    const older = (await readdir(libraries)).sort().slice(0, -KEPT_LIBRARIES);
    for (const name of older) await rm(join(libraries, name));
    return library;
  }

  /** What the host was made of. Another one needs a new start of the app. */
  async function describeHost(app: MacosInstalledApp): Promise<string> {
    const { program: _, rasterizeSvg: __, icon, helpers, ...rest } = app;
    const files = [
      ...live.host,
      ...Object.values(helpers ?? {}).map(({ path }) => path),
      ...(app.signing?.entitlementsPath ? [app.signing.entitlementsPath] : []),
      ...filesOfExtensions(app.extensions),
    ];
    const contents = await Promise.all(
      files.map(async (path) => computeSha256Hex(await readFile(path))),
    );
    const picture = icon && {
      ...icon,
      ...('bytes' in icon && { bytes: computeSha256Hex(icon.bytes) }),
    };
    const described = { ...rest, icon: picture, helpers: Object.keys(helpers ?? {}) };
    return computeSha256Hex(
      serializeCanonicalJson([contents, JSON.parse(JSON.stringify(described))]),
    );
  }

  /** Why the app in place has to be replaced; `undefined` when it is this host. */
  async function whyReplace(host: string): Promise<string | undefined> {
    const plist = join(bundlePath, 'Contents', 'Info.plist');
    const args = ['-extract', FOLDER_KEY, 'raw', '-o', '-', plist];
    const { exitCode, stdout } = await runner.runCommand(PLUTIL_PATH, args);
    if (exitCode !== 0 || stdout.trim() !== folder) return 'it takes edits from now on';
    return (await textOf(join(workDirectory, 'host'))) === host
      ? undefined
      : 'a part that needs a new start changed';
  }

  /** Puts the host into the place of the installed app, with this build inside. */
  async function install(app: MacosInstalledApp, library: string, host: string) {
    const { program: _, ...rest } = app;
    const { appPath, signature } = await buildMacosApp({
      ...rest,
      outputDirectory: join(workDirectory, 'app'),
      program: { kind: 'swift', sources: live.host, configuration: 'local' },
      infoPlist: { ...app.infoPlist, [FOLDER_KEY]: folder },
      resources: { ...app.resources, [OWN_LIBRARY]: library },
      signing: { ...app.signing, timestamp: false },
      runner,
    });
    await installMacosApp({
      ...{ source: appPath, bundlePath, runner, force: true },
      open: options.behindArgs ? 'behind' : true,
      bundleIdentifier: app.bundleIdentifier,
      teamIdentifier: signature.teamIdentifier,
      ...(options.quietArgs && { quietArgs: options.quietArgs }),
      ...(options.behindArgs && { behindArgs: options.behindArgs }),
      ...(options.adapter && { adapter: options.adapter }),
    });
    await writeFile(join(workDirectory, 'host'), host);
  }

  const place = (app: MacosInstalledApp) => ({
    ...{ bundlePath, runner },
    bundleIdentifier: app.bundleIdentifier,
  });
  const runs = async (app: MacosInstalledApp) =>
    (await inspectMacosApp(place(app))).pids.length > 0;

  /** What the running app says of the build, or why nobody waits for that any more. */
  async function answer(
    app: MacosInstalledApp,
    library: string,
  ): Promise<{ readonly words: string } | { readonly reason: string }> {
    const end = performance.now() + PATIENCE_MS;
    let edited = false;
    void wanted.promise.then(() => {
      edited = true;
    });
    while (performance.now() < end && !edited && !signal?.aborted) {
      const [path, words] = (await textOf(join(folder, 'shown'))).split('\n');
      if (path === library) return { words: words ?? '' };
      await sleep(ANSWER_POLL_MS);
      if (!(await runs(app))) {
        hasEnded = true;
        throw new Error(
          'The app ended while it took the edit. The next edit starts it again.',
        );
      }
    }
    if (edited) return { reason: 'a newer edit is on its way' };
    if (signal?.aborted) return { reason: 'nobody follows the edits any more' };
    return { reason: 'the person is in the middle of something' };
  }

  async function bring(app: MacosInstalledApp): Promise<MacosInstalledLiveEvent> {
    const began = performance.now();
    const since = () => Math.round(performance.now() - began);
    const library = await compile(app);
    const compileMs = since();
    // Asked before the app sees the build: one that ends over it did run.
    const isRunning = await runs(app);
    await put('next', library);
    const host = await describeHost(app);
    const reason = hasEnded ? 'it had ended' : await whyReplace(host);
    if (reason !== undefined) {
      await install(app, library, host);
      hasEnded = false;
      return { kind: 'started', reason, ms: since() };
    }
    if (!isRunning)
      return { kind: 'waiting', reason: 'the app does not run; its next start has it' };
    const answered = await answer(app, library);
    if ('reason' in answered) return { kind: 'waiting', reason: answered.reason };
    const { words } = answered;
    return words === 'ok'
      ? { kind: 'shown', compileMs, ms: since() }
      : { kind: 'failed', message: `The app keeps the build it has: ${words}` };
  }

  const watch = watchSources(() => wanted.resolve());
  try {
    for (;;) {
      wanted = Promise.withResolvers<void>();
      try {
        const app = await options.app();
        if (!options.once)
          watch.add([
            ...[...app.program.sources, ...live.app, ...live.host],
            ...filesOfExtensions(app.extensions),
          ]);
        onEvent(await bring(app));
      } catch (error) {
        if (options.once) throw error;
        onEvent({ kind: 'failed', message: messageOf(error) });
      }
      if (options.once || signal?.aborted) return;
      if (signal) await raceAbort(wanted.promise, signal).catch(() => undefined);
      else await wanted.promise;
      if (signal?.aborted) return;
    }
  } finally {
    watch.close();
  }
}
