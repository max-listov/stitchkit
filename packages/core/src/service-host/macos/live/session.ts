/**
 * An app that shows an edit of its Swift files at once, while an agent or a person works on them.
 *
 * New function bodies are put into the running app. When the shape of the code changed, only what
 * changed is compiled and the app starts again in the same place. A build that fails leaves the
 * window as it is and shows the reason in it.
 */
import { chmod, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { messageOf } from '../../../internal/error-message';
import { type BuildMacosAppOptions, defaultExecutableName } from '../app-build';
import { MacosAppError } from '../app-error';
import { forgetRegistration } from '../launch-services';
import { createDefaultMacosCommandRunner, type MacosCommandRunner } from '../runner';
import { DEFAULT_MINIMUM_SYSTEM, type MacosSwiftProgram } from '../swift-program';
import { createLiveCompiler, type LiveFile } from './build';
import { openAppLink, type RunningApp } from './link';
import { type LiveMember, type LiveSource, planLiveEdit } from './plan';
import { createLiveProcess } from './process';
import { watchSources } from './watch';

const ANSWER_TIMEOUT_MS = 3_000;

/** The app that is worked on: what {@link buildMacosApp} takes, with Swift sources. */
export interface MacosLiveApp
  extends Pick<
    BuildMacosAppOptions,
    | 'name'
    | 'executableName'
    | 'bundleIdentifier'
    | 'version'
    | 'presence'
    | 'minimumSystemVersion'
    | 'infoPlist'
    | 'icon'
    | 'resources'
  > {
  /** With the files of `macosLiveSources()` of `stitchkit-macos`. */
  readonly program: Omit<MacosSwiftProgram, 'architectures' | 'configuration'>;
}

/** What happened to an edit. */
export type MacosLiveEvent =
  /** All of the app is compiled, which takes minutes where the build first waits for its turn. */
  | { readonly kind: 'building' }
  /** The app runs: for the first time, or again after a change that needs a new start. */
  | { readonly kind: 'started'; readonly reason: string; readonly ms: number }
  /** The running app has new function bodies. */
  | {
      readonly kind: 'replaced';
      readonly functions: readonly string[];
      readonly ms: number;
    }
  /** The build failed. The app that runs stays as it is. */
  | { readonly kind: 'failed'; readonly message: string };

/** Options for {@link runMacosAppLive}. */
export interface RunMacosAppLiveOptions {
  /**
   * Describes the app; asked again after every edit, so new files and generated ones are seen. Give
   * it a name and a bundle identifier of its own, or it takes the place of the installed app.
   */
  readonly app: () => MacosLiveApp | Promise<MacosLiveApp>;
  /** Absolute directory for the build, kept from one time to the next. End it in `.noindex`. */
  readonly workDirectory: string;
  /** Arguments of the app. */
  readonly args?: readonly string[];
  /** Variables of the app. */
  readonly environment?: Readonly<Record<string, string>>;
  readonly onEvent?: (event: MacosLiveEvent) => void;
  /** Ends the app and the call. */
  readonly signal?: AbortSignal;
  readonly runner?: MacosCommandRunner;
}

/** What the running app is made of. */
interface Standing {
  readonly files: readonly LiveFile[];
  readonly live: Map<string, LiveSource>;
}

/** Runs an app and shows edits of its Swift files in it. Resolves when the person quits it. */
export async function runMacosAppLive(options: RunMacosAppLiveOptions): Promise<void> {
  const {
    workDirectory,
    args = [],
    environment = {},
    onEvent = () => undefined,
  } = options;
  if (!workDirectory.startsWith('/'))
    throw new MacosAppError('INVALID_CONFIG', 'workDirectory must be an absolute path');
  const runner = options.runner ?? createDefaultMacosCommandRunner();
  const first = await options.app();
  const executableName = first.executableName ?? defaultExecutableName(first);
  await mkdir(workDirectory, { recursive: true });
  const compiler = createLiveCompiler({
    directory: join(workDirectory, 'live'),
    moduleName: executableName,
    minimumSystem: first.minimumSystemVersion ?? DEFAULT_MINIMUM_SYSTEM,
    flags: first.program.flags ?? [],
    turn: first.program,
    runner: options.runner,
    onLargeBuild: () => onEvent({ kind: 'building' }),
  });
  const socketDirectory = await mkdtemp(join(tmpdir(), 'sk-live-'));
  await chmod(socketDirectory, 0o700);
  const link = await openAppLink({
    socketPath: join(socketDirectory, 'app'),
    answerTimeoutMs: ANSWER_TIMEOUT_MS,
  });
  const appPath = join(workDirectory, 'app', `${first.name}.app`);
  const host = createLiveProcess({
    ...{ appPath, executableName, args, environment, link, runner },
    signal: options.signal,
  });
  const done = Promise.withResolvers<void>();
  let running: RunningApp | undefined;
  let standing: Standing | undefined;
  let closed = false;

  async function restart(
    app: MacosLiveApp,
    files: readonly LiveFile[],
    reason: string,
    began: number,
  ): Promise<void> {
    const program = await compiler.compile(files);
    const live = await compiler.parse(files);
    const before = running;
    running = undefined;
    if (before) await host.leave(before);
    await host.assemble(app, program);
    const started = await host.open();
    running = started;
    standing = { files, live };
    void started.ended.then(() => {
      if (running === started) done.resolve();
    });
    onEvent({ kind: 'started', reason, ms: Math.round(performance.now() - began) });
  }

  /** Puts new bodies into the running app; answers why that was not possible. */
  async function replace(
    app: RunningApp,
    before: Standing,
    files: readonly LiveFile[],
    began: number,
  ): Promise<string | undefined> {
    const known = new Map(before.files.map((file) => [file.name, file.text]));
    if (files.length !== known.size || files.some(({ name }) => !known.has(name)))
      return 'the list of files changed';
    const changed = files.filter(({ name, text }) => known.get(name) !== text);
    const parsed = await compiler.parse(changed);
    const changes: { file: LiveFile; members: readonly LiveMember[] }[] = [];
    for (const file of changed) {
      const [old, now] = [before.live.get(file.name), parsed.get(file.name)];
      if (!old || !now) return `${file.name} is new`;
      const plan = planLiveEdit(old, now);
      if (plan.kind === 'restart') return `${file.name}: ${plan.reason}`;
      if (plan.kind === 'replace') changes.push({ file, members: plan.members });
    }
    if (changes.length > 0) {
      const library = await compiler.replace(changes).catch((error: unknown) => error);
      // What cannot be said in a replacement, or a mistake in the code: the whole build tells.
      if (typeof library !== 'string') return 'the change needs the whole program';
      await host.signLibrary(library);
      const refused = await app.load(library);
      if (refused !== undefined) return `the running app refused it: ${refused}`;
    }
    standing = { files, live: new Map([...before.live, ...parsed]) };
    app.tell(null);
    if (changes.length > 0)
      onEvent({
        kind: 'replaced',
        functions: changes.flatMap(({ members }) =>
          members.map(({ owner, selector }) =>
            owner ? `${owner}.${selector}` : selector,
          ),
        ),
        ms: Math.round(performance.now() - began),
      });
    return undefined;
  }

  async function follow(): Promise<void> {
    const began = performance.now();
    try {
      const app = await options.app();
      const files = await compiler.read(app.program);
      watchFiles(files);
      const reason =
        running && standing
          ? await replace(running, standing, files, began)
          : 'the session begins';
      if (reason !== undefined && !closed) await restart(app, files, reason, began);
    } catch (error) {
      if (closed) return;
      const message = messageOf(error);
      running?.tell(message);
      onEvent({ kind: 'failed', message });
    }
  }

  let edited = false;
  let working: Promise<void> | undefined;
  /** One build at a time; edits during it are one more. */
  function work(): Promise<void> {
    working ??= (async () => {
      do {
        edited = false;
        await follow();
      } while (edited && !closed);
      working = undefined;
    })();
    return working;
  }

  const watch = watchSources(() => {
    edited = true;
    void work();
  });
  const watchFiles = (files: readonly LiveFile[]) =>
    watch.add(files.flatMap(({ path }) => (path ? [path] : [])));

  const abort = () => done.resolve();
  options.signal?.addEventListener('abort', abort, { once: true });
  try {
    if (options.signal?.aborted) return;
    await work();
    // Without a first start there is no window that could show what is wrong.
    if (!running) watchFiles(await compiler.read(first.program));
    await done.promise;
  } finally {
    closed = true;
    options.signal?.removeEventListener('abort', abort);
    watch.close();
    await working;
    if (running) await host.leave(running);
    await link.close();
    await rm(socketDirectory, { recursive: true, force: true });
    await forgetRegistration({ bundlePath: appPath, runner }).catch(() => undefined);
  }
}
