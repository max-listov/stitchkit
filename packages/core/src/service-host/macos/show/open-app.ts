import { assertTimerMs } from '../../../internal/deadline';
import type { MacosAppPlace } from '../app-install';
import { startMacosAppQuietly } from '../app-start';
import { windowRefusal } from './refusals';

const START_MS = 20_000;
const AGAIN_MS = 250;

/** Options for {@link askMacosWindow}. */
export interface AskMacosWindowOptions<TShown> {
  /** Asks the window. The error code `APP_NOT_OPEN` says that no app listens. */
  readonly ask: () => Promise<TShown>;
  /** The app that belongs to the service which is asked. */
  readonly app: MacosAppPlace;
  /** What the app is started with. Default `['--menu-only']`. */
  readonly quietArgs?: readonly string[];
  /** How a person gets a newer app, for example `Update it: home app install`. */
  readonly updateHint?: string;
  /** How long a started app may take before it listens. Default twenty seconds. */
  readonly startMs?: number;
}

const isNotOpen = (error: unknown) =>
  error instanceof Error && 'code' in error && error.code === 'APP_NOT_OPEN';

/**
 * The command's side: asks the window, and starts an app that is closed, behind whatever a person does
 * and without its usual window. One that runs is never started, because macOS would show its window and
 * give it the keyboard.
 */
export async function askMacosWindow<TShown>({
  ask,
  app,
  quietArgs,
  updateHint,
  startMs = START_MS,
}: AskMacosWindowOptions<TShown>): Promise<TShown> {
  assertTimerMs('askMacosWindow startMs', startMs);
  const first = await answerOf(ask);
  if ('shown' in first) return first.shown;
  const start = await startMacosAppQuietly(app, quietArgs);
  if (start.state === 'missing') throw first.notOpen;
  if (start.state === 'failed') throw windowRefusal('APP_NOT_STARTED', start.reason);
  const until = performance.now() + startMs;
  while (performance.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, AGAIN_MS));
    const next = await answerOf(ask);
    if ('shown' in next) return next.shown;
  }
  throw windowRefusal(
    'APP_SILENT',
    start.state === 'runs'
      ? 'The app runs and does not listen to this command.'
      : 'The app was started and does not answer.',
    { hint: updateHint, cause: first.notOpen },
  );
}

/** Any other error is the answer. */
async function answerOf<TShown>(
  ask: () => Promise<TShown>,
): Promise<{ shown: TShown } | { notOpen: unknown }> {
  try {
    return { shown: await ask() };
  } catch (error) {
    if (!isNotOpen(error)) throw error;
    return { notOpen: error };
  }
}
