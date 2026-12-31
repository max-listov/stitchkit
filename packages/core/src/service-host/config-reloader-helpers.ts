import {
  type BackoffPolicy,
  BackoffPolicySchema,
  createBackoff,
} from '../internal/backoff';
import { assertTimerMs } from '../internal/deadline';
import {
  type ConfigReloaderOptions,
  type ConfigReloaderShutdownOptions,
  DEFAULT_CONFIG_START_TIMEOUT_MS,
  DEFAULT_CONFIG_STOP_TIMEOUT_MS,
  DEFAULT_CONFIG_UPDATE_TIMEOUT_MS,
} from './config-reloader-contract';
import {
  type ConfigReloaderClock,
  DEFAULT_CONFIG_RELOADER_CLOCK,
  runBoundedOperation,
  safeCallObserver,
  validateConfigValue,
} from './config-reloader-source';

const DEFAULT_CONFIG_BACKOFF: BackoffPolicy = {
  minDelayMs: 1_000,
  maxDelayMs: 30_000,
  jitter: 0.2,
};

/** Validated timing, rollback, and clock settings derived from {@link ConfigReloaderOptions}. */
export interface ResolvedReloaderSettings {
  readonly backoff: BackoffPolicy;
  readonly startMs: number;
  readonly stopMs: number;
  readonly updateMs: number;
  readonly rollback: boolean;
  readonly clock: ConfigReloaderClock;
}

/** Resolve and validate timing bounds and defaults for a config reloader. */
export function resolveReloaderSettings<TConfig, THandle>(
  options: ConfigReloaderOptions<TConfig, THandle>,
): ResolvedReloaderSettings {
  const settings: ResolvedReloaderSettings = {
    backoff: BackoffPolicySchema.parse(options.backoff ?? DEFAULT_CONFIG_BACKOFF),
    startMs: options.startTimeoutMs ?? DEFAULT_CONFIG_START_TIMEOUT_MS,
    stopMs: options.stopTimeoutMs ?? DEFAULT_CONFIG_STOP_TIMEOUT_MS,
    updateMs: options.updateTimeoutMs ?? DEFAULT_CONFIG_UPDATE_TIMEOUT_MS,
    rollback: options.rollbackOnStartFailure ?? true,
    clock: options.clock ?? DEFAULT_CONFIG_RELOADER_CLOCK,
  };
  assertTimerMs('startTimeoutMs', settings.startMs);
  assertTimerMs('stopTimeoutMs', settings.stopMs);
  assertTimerMs('updateTimeoutMs', settings.updateMs);
  return settings;
}

/** Watches the source from before its first read, so that a change during the start is not lost. */
export function watchConfigSource<TConfig, THandle>(
  options: ConfigReloaderOptions<TConfig, THandle>,
): { stop: () => void; follow(reload: () => void): void } {
  let told: (() => void) | undefined;
  let isChanged = false;
  const stop = options.source.watch(
    () => {
      isChanged = true;
      told?.();
    },
    (error) => safeCallObserver(() => options.onError?.({ phase: 'watch', error })),
  );
  return {
    stop,
    follow(reload) {
      told = reload;
      if (isChanged) reload();
    },
  };
}

/** The next attempt of what failed: one timer at most, and none while nothing has failed. */
export function createReloadRetry(cfg: ResolvedReloaderSettings, attempt: () => void) {
  const backoff = createBackoff(cfg.backoff);
  let cancelTimer: (() => void) | null = null;
  const cancel = () => {
    cancelTimer?.();
    cancelTimer = null;
  };
  return {
    cancel,
    settle(hasFailed: boolean) {
      cancel();
      if (!hasFailed) return backoff.reset();
      cancelTimer = cfg.clock.schedule(() => {
        cancelTimer = null;
        attempt();
      }, backoff.next());
    },
  };
}

/**
 * Read and validate the initial config snapshot and start the initial handle,
 * stopping any late-resolving handle if startup times out.
 */
export async function startInitialReloaderHandle<TConfig, THandle>(
  options: ConfigReloaderOptions<TConfig, THandle>,
  cfg: ResolvedReloaderSettings,
): Promise<{ handle: THandle; config: TConfig; digest: string }> {
  const initial = await options.source.read();
  if (initial.state !== 'valid') {
    if (initial.state === 'unchanged')
      throw new Error('Config source returned unchanged');
    const detail = initial.state === 'invalid' ? initial.detail : 'Config is missing';
    const key = initial.state === 'invalid' ? initial.failureKey : 'missing';
    safeCallObserver(() => options.onInvalidConfig?.(detail, key));
    throw new Error(`Startup config failed: ${detail}`);
  }
  const valid = await validateConfigValue(
    options.validate,
    initial.config,
    initial.digest,
  );
  if (!valid.ok) {
    safeCallObserver(() => options.onInvalidConfig?.(valid.detail, valid.key));
    throw valid.error;
  }
  const handle = await runBoundedOperation(
    'start',
    (sig) => options.start(initial.config, sig),
    cfg.startMs,
    cfg.clock,
    undefined,
    (lateHandle) => {
      void runBoundedOperation(
        'stop',
        (sig) => options.stop(lateHandle, sig),
        cfg.stopMs,
        cfg.clock,
      ).catch((err: unknown) =>
        safeCallObserver(() =>
          options.onError?.({ phase: 'stop', error: err, digest: initial.digest }),
        ),
      );
    },
  );
  return { handle, config: initial.config, digest: initial.digest };
}

/** Narrow a sync-or-async return value to a thenable without wrapping sync values. */
export function isPromiseLike<T>(value: T | PromiseLike<T>): value is PromiseLike<T> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    'then' in value &&
    typeof value.then === 'function'
  );
}

/** A `start` and what became of it, which its deadline alone does not tell. */
export interface TrackedStart<THandle> {
  readonly run: (signal: AbortSignal) => THandle | Promise<THandle>;
  /** The start itself, when it takes time. */
  readonly task: Promise<THandle> | null;
  readonly outcome: 'pending' | 'resolved' | 'rejected';
}

export function trackStart<THandle>(
  start: (signal: AbortSignal) => THandle | Promise<THandle>,
): TrackedStart<THandle> {
  let task: Promise<THandle> | null = null;
  let outcome: TrackedStart<THandle>['outcome'] = 'pending';
  return {
    get task() {
      return task;
    },
    get outcome() {
      return outcome;
    },
    run(signal) {
      let result: THandle | Promise<THandle>;
      try {
        result = start(signal);
      } catch (error) {
        outcome = 'rejected';
        throw error;
      }
      if (!isPromiseLike(result)) {
        outcome = 'resolved';
        return result;
      }
      task = Promise.resolve(result);
      task.then(
        () => {
          outcome = 'resolved';
        },
        () => {
          outcome = 'rejected';
        },
      );
      return result;
    },
  };
}

/**
 * Arm the deadline timer and external abort listener for a reloader shutdown,
 * aborting `shutdownAbort` at most once and returning a forced-reason reader and cleanup.
 */
export function armShutdownDeadline(
  shutdownAbort: AbortController,
  opts: ConfigReloaderShutdownOptions,
  defaultGraceMs: number,
  clock: ConfigReloaderClock,
): { forcedReason(): 'deadline' | 'signal' | undefined; disarm(): void } {
  let forced: 'deadline' | 'signal' | undefined;
  let cancelDeadline: (() => void) | null = null;
  const force = (reason: 'deadline' | 'signal') => {
    if (forced !== undefined) return;
    forced = reason;
    shutdownAbort.abort(new Error(`ConfigReloader shutdown forced by ${reason}`));
  };
  const onExternal = () => force('signal');
  const graceMs = opts.gracePeriodMs ?? defaultGraceMs;
  if (opts.signal?.aborted) force('signal');
  else if (graceMs === 0) force('deadline');
  else {
    opts.signal?.addEventListener('abort', onExternal, { once: true });
    cancelDeadline = clock.schedule(() => force('deadline'), graceMs);
  }
  return {
    forcedReason: () => forced,
    disarm() {
      cancelDeadline?.();
      opts.signal?.removeEventListener('abort', onExternal);
    },
  };
}
