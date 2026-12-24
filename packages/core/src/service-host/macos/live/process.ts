/** The app of a live session on this Mac: how it is put together, started and ended. */
import { copyFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { withSignalDeadline } from '../../../internal/deadline';
import { errnoOf } from '../../../internal/errno';
import { sleep } from '../../../internal/timers';
import { buildMacosApp } from '../app-build';
import { OPEN_PATH, runOrRefuse } from '../app-command';
import { resolveSigningIdentity, signBundle } from '../codesign';
import { CODESIGN_PATH, type MacosCommandRunner } from '../runner';
import type { AppLink, RunningApp } from './link';
import type { MacosLiveApp } from './session';

const START_TIMEOUT_MS = 30_000;
const LEAVE_TIMEOUT_MS = 3_000;
const LEAVE_POLL_MS = 50;

export interface LiveProcess {
  assemble(app: MacosLiveApp, program: string): Promise<void>;
  open(): Promise<RunningApp>;
  leave(app: RunningApp): Promise<void>;
  /** Signs a library so that the app, which allows only its own developer's code, takes it. */
  signLibrary(path: string): Promise<void>;
}

export function createLiveProcess(options: {
  readonly appPath: string;
  readonly executableName: string;
  readonly args: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
  readonly link: AppLink;
  readonly signal: AbortSignal | undefined;
  readonly runner: MacosCommandRunner;
}): LiveProcess {
  const { appPath, executableName, args, environment, link, runner } = options;
  let identity: string | undefined;
  let left: { state: unknown; windows: number } | undefined;

  /** Puts the compiled program into the app and signs it, the whole app only once. */
  async function assemble(app: MacosLiveApp, program: string): Promise<void> {
    if (identity === undefined) {
      const { program: _, ...rest } = app;
      await buildMacosApp({
        ...rest,
        executableName,
        outputDirectory: dirname(appPath),
        program: { kind: 'file', path: program },
        signing: { timestamp: false },
        runner,
      });
      identity = await resolveSigningIdentity({ runner });
      return;
    }
    await copyFile(program, join(appPath, 'Contents', 'MacOS', executableName));
    await signBundle({ bundlePath: appPath, identity, timestamp: false, runner });
  }

  async function open(): Promise<RunningApp> {
    // The second time the person is somewhere else, perhaps in the middle of a word.
    const again = left !== undefined;
    const quiet = again && left?.windows === 0 && !args.includes('--menu-only');
    const variables = { ...environment, STITCH_LIVE_SOCKET: link.socketPath };
    const given = [...args, ...(quiet ? ['--menu-only'] : [])];
    const late = () =>
      new Error(`the app did not call within ${START_TIMEOUT_MS} ms after its start`);
    return withSignalDeadline(START_TIMEOUT_MS, options.signal, late, async (signal) => {
      const calls = link.next(left?.state ?? null, signal);
      await runOrRefuse(runner, OPEN_PATH, [
        ...['-n', ...(again ? ['-g'] : []), appPath],
        ...Object.entries(variables).flatMap(([name, value]) => [
          '--env',
          `${name}=${value}`,
        ]),
        ...(given.length > 0 ? ['--args', ...given] : []),
      ]);
      return calls;
    });
  }

  /** Ends the app and keeps what the next one goes on with. */
  async function leave(app: RunningApp): Promise<void> {
    left = (await app.leave()) ?? left ?? { state: null, windows: 1 };
    const waited = await Promise.race([
      app.ended.then(() => true),
      sleep(LEAVE_TIMEOUT_MS).then(() => false),
    ]);
    if (waited && !isAlive(app.pid)) return;
    for (let tries = 0; isAlive(app.pid) && tries < 20; tries += 1)
      await sleep(LEAVE_POLL_MS);
    if (isAlive(app.pid)) process.kill(app.pid, 'SIGKILL');
  }

  return {
    assemble,
    open,
    leave,
    signLibrary: (path) => signLibrary(runner, identity ?? '-', path),
  };
}

/** Signs a library so that an app with the hardened runtime of the same developer loads it. */
export async function signLibrary(
  runner: MacosCommandRunner,
  identity: string,
  path: string,
): Promise<void> {
  await runOrRefuse(runner, CODESIGN_PATH, [
    ...['--force', '--timestamp=none', '--options', 'runtime'],
    ...['--sign', identity, path],
  ]);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errnoOf(error) === 'EPERM';
  }
}
