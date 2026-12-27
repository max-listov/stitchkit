import type { ManagedResourceContext } from '../application/resource';
import { linkAbortSignals } from '../internal/abort-race';
import type { NativeCommandSettlement } from './contract';
import {
  ManagedSubprocessCommandSpecSchema,
  ManagedSubprocessError,
  type ParsedManagedSubprocessCommandSpec,
  type ParsedManagedSubprocessConfig,
} from './managed-subprocess-contract';
import type {
  ObservedSubprocessExit,
  ReadinessAttemptTarget,
} from './managed-subprocess-readiness';
import { type NativeCommandStream, streamNativeCommand } from './stream';

/** Active spawned subprocess attempt managed by {@link ManagedSubprocessSupervisor}. */
export interface RunningSubprocessAttempt extends ReadinessAttemptTarget {
  readonly stopAbort: AbortController;
  readonly killAbort: AbortController;
  readonly proc: NativeCommandStream;
  exitRecorded: boolean;
  stop(forceNow?: boolean): Promise<void>;
}

/** Route an observer or isolated supervision error to `onError` without allowing observer throws to escape. */
export function isolateSubprocessObserver(
  error: unknown,
  onError?: (error: unknown) => void,
): void {
  if (!onError) return;
  try {
    onError(error);
  } catch {
    // Observers never own supervision or shutdown.
  }
}

/** Resolve static or factory command spec and enforce strict schema (refusing supervisor-owned keys). */
export async function resolveSubprocessCommandSpec(
  command: ParsedManagedSubprocessConfig['command'],
  context: ManagedResourceContext,
): Promise<ParsedManagedSubprocessCommandSpec> {
  const raw = typeof command === 'function' ? await command(context) : command;
  return ManagedSubprocessCommandSpecSchema.parse(raw);
}

/**
 * Drain one `ReadableStream<Uint8Array>` concurrently so `streamNativeCommand`'s 1 MiB
 * backpressure queue never blocks the child, isolating observer throws and cancelling cleanly
 * on stop without letting a hung observer stall shutdown.
 */
function attachOutputDrain(input: {
  readonly stream: ReadableStream<Uint8Array>;
  readonly channel: 'stdout' | 'stderr';
  readonly generation: number;
  readonly attempt: number;
  readonly stopSignal: AbortSignal;
  readonly onOutput?: ParsedManagedSubprocessConfig['onOutput'];
  readonly onError?: ParsedManagedSubprocessConfig['onError'];
}): () => void {
  const { stream, channel, generation, attempt, stopSignal, onOutput, onError } = input;
  if (!onOutput) {
    void stream.cancel().catch(() => undefined);
    return () => {
      void stream.cancel().catch(() => undefined);
    };
  }
  const reader = stream.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  stopSignal.addEventListener('abort', cancel, { once: true });
  void (async () => {
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        if (stopSignal.aborted) break;
        try {
          await onOutput({ stream: channel, bytes: next.value, generation, attempt });
        } catch (error) {
          isolateSubprocessObserver(error, onError);
        }
      }
    } catch {
      // Expected when `streamNativeCommand` stops or errors its output channels.
    } finally {
      stopSignal.removeEventListener('abort', cancel);
      try {
        reader.releaseLock();
      } catch {
        // Ignore if reader is already cancelled/released.
      }
    }
  })();
  return cancel;
}

/** Spawn one guarded subprocess attempt over `streamNativeCommand` with concurrent pipe drain. */
export function spawnSubprocessAttempt(input: {
  readonly config: ParsedManagedSubprocessConfig;
  readonly generation: number;
  readonly attempt: number;
  readonly spec: ParsedManagedSubprocessCommandSpec;
  readonly forceSignal: AbortSignal;
  readonly onPid: (pid: number, attempt: RunningSubprocessAttempt) => void;
}): RunningSubprocessAttempt {
  const { config, generation, attempt, spec, forceSignal, onPid } = input;
  const stopAbort = new AbortController();
  const killAbort = new AbortController();
  const killLink = linkAbortSignals(forceSignal, killAbort.signal);
  const leaderResolvers = Promise.withResolvers<number>();
  void leaderResolvers.promise.catch(() => undefined);
  let leaderExit: { exitCode: number | null; signal: string | null } | undefined;
  let observedExit: ObservedSubprocessExit | undefined;

  let proc: NativeCommandStream;
  try {
    proc = streamNativeCommand({
      executable: spec.executable,
      args: spec.args,
      ...(spec.cwd !== undefined && { cwd: spec.cwd }),
      ...(spec.env !== undefined && { env: spec.env }),
      envPolicy: spec.envPolicy,
      rights: spec.rights,
      signal: stopAbort.signal,
      group: 'own',
      ownerLoss: 'terminate',
      descendants: 'terminate-after-leader',
      drainTimeoutMs: config.drainTimeoutMs,
      cleanupTimeoutMs: config.cleanupTimeoutMs,
      stop: {
        target: config.stop.target,
        signal: config.stop.signal,
        graceMs: config.stop.graceMs,
        killOn: killLink.signal,
      },
      onLeaderStarted: ({ pid }) => {
        leaderResolvers.resolve(pid);
        onPid(pid, running);
      },
      onLeaderSettled: (event: NativeCommandSettlement) => {
        if (event.kind === 'exit' || event.kind === 'stopped') {
          leaderExit = { exitCode: event.exitCode, signal: event.signal };
        }
      },
    });
  } catch (error) {
    killLink.release();
    throw error;
  }

  const cancelStdoutDrain = attachOutputDrain({
    stream: proc.stdout,
    channel: 'stdout',
    generation,
    attempt,
    stopSignal: stopAbort.signal,
    onOutput: config.onOutput,
    onError: config.onError,
  });
  const cancelStderrDrain = attachOutputDrain({
    stream: proc.stderr,
    channel: 'stderr',
    generation,
    attempt,
    stopSignal: stopAbort.signal,
    onOutput: config.onOutput,
    onError: config.onError,
  });

  const settledExit = proc.result
    .then(
      (result): ObservedSubprocessExit => ({
        exitCode: leaderExit?.exitCode ?? result.exitCode,
        signal: leaderExit?.signal ?? result.signal,
      }),
      (error: unknown): ObservedSubprocessExit => ({
        exitCode: leaderExit?.exitCode ?? null,
        signal: leaderExit?.signal ?? null,
        error,
      }),
    )
    .then((exit) => {
      observedExit = exit;
      // Deterministically surface ManagedSubprocessError('STARTUP_EXITED') with original cause
      // whether leaderStarted rejects first or settledExit fires exitAbort first.
      leaderResolvers.reject(
        new ManagedSubprocessError(
          'STARTUP_EXITED',
          `Managed subprocess "${config.id}" exited before leader started`,
          exit.error !== undefined ? { cause: exit.error } : undefined,
        ),
      );
      killLink.release();
      return exit;
    });
  void settledExit.catch(() => undefined);

  let stopInFlight: Promise<void> | undefined;
  const running: RunningSubprocessAttempt = {
    attempt,
    stopAbort,
    killAbort,
    proc,
    exitRecorded: false,
    leaderStarted: leaderResolvers.promise,
    settledExit,
    isExited: () => observedExit !== undefined,
    getExit: () => observedExit,
    stop: (forceNow = false) => {
      if (forceNow) killAbort.abort();
      if (!stopInFlight) {
        stopAbort.abort();
        cancelStdoutDrain();
        cancelStderrDrain();
        // Propagate NativeCommandError('COMMAND_CLEANUP') so callers and createApplication
        // never mistake unproven process-group cleanup for a clean shutdown.
        stopInFlight = proc.stop().finally(() => settledExit.then(() => undefined));
      }
      return stopInFlight;
    },
  };
  return running;
}
