/** A macOS `.app` wrapped as a {@link ProductPausePart}. */
import { assertTimerMs } from '../../internal/deadline';
import type { ProductPausePart } from '../product-pause';
import { MacosAppError } from './app-error';
import { inspectMacosApp, type MacosAppPlace, quitMacosApp } from './app-install';
import { QUIET_ARGS, startMacosAppQuietly } from './app-start';

/** Options for {@link macosAppPart}. */
export interface MacosAppPausePartOptions extends MacosAppPlace {
  /** How long the running app may take to quit. Default `10_000` ms. */
  readonly quitTimeoutMs?: number;
  /** Arguments passed to `startMacosAppQuietly` so the app resumes without raising its window. Default `['--menu-only']`. */
  readonly quietArgs?: readonly string[];
}

/**
 * Wrap a macOS `.app` bundle as a {@link ProductPausePart}: detects running
 * instances via `inspectMacosApp`, quits via the same `quit` path
 * `installMacosApp` uses, and restarts quietly via `startMacosAppQuietly`
 * without bringing a window to the front.
 */
export function macosAppPart(options: MacosAppPausePartOptions): ProductPausePart {
  if (options.quitTimeoutMs !== undefined) {
    assertTimerMs('macosAppPart quitTimeoutMs', options.quitTimeoutMs);
  }
  const quietArgs = options.quietArgs ?? QUIET_ARGS;
  return {
    async isActive() {
      const status = await inspectMacosApp(options);
      return status.installed && status.pids.length > 0;
    },
    async stop() {
      await quitMacosApp(options, options.quitTimeoutMs);
    },
    async start() {
      const started = await startMacosAppQuietly(options, quietArgs);
      if (started.state === 'started' || started.state === 'runs') return;
      if (started.state === 'failed') {
        throw new MacosAppError('COMMAND_FAILED', started.reason);
      }
      throw new MacosAppError(
        'NOT_INSTALLED',
        `The app ${options.bundleIdentifier} is not installed at ${options.bundlePath}`,
      );
    },
  };
}
