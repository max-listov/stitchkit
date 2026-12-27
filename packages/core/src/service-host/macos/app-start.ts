import { OPEN_PATH } from './app-command';
import { inspectMacosApp, type MacosAppPlace } from './app-install';
import { createDefaultMacosCommandRunner } from './runner';

/** `StitchApp` of `stitchkit-macos` starts in the menu bar with it, without its usual window. */
export const QUIET_ARGS: readonly string[] = ['--menu-only'];

/** What was found at the place of the app, and what came of it. */
export type QuietStart =
  | { readonly state: 'missing' | 'runs' | 'started' }
  | { readonly state: 'failed'; readonly reason: string };

/**
 * Starts an app that is closed, behind whatever a person does. One that runs is never started,
 * because macOS would show its window and give it the keyboard.
 */
export async function startMacosAppQuietly(
  app: MacosAppPlace,
  quietArgs: readonly string[] = QUIET_ARGS,
): Promise<QuietStart> {
  const runner = app.runner ?? createDefaultMacosCommandRunner();
  const { installed, pids, bundlePath } = await inspectMacosApp({ ...app, runner });
  if (!installed) return { state: 'missing' };
  if (pids.length > 0) return { state: 'runs' };
  const { exitCode, stderr } = await runner.runCommand(OPEN_PATH, [
    '-g',
    bundlePath,
    '--args',
    ...quietArgs,
  ]);
  if (exitCode === 0) return { state: 'started' };
  return {
    state: 'failed',
    reason: `macOS did not start the app: ${stderr.trim() || `exit ${exitCode}`}`,
  };
}
