import type { ManagedResourceContext } from '../application/resource';
import { abortReason, linkAbortSignals, raceAbort } from '../internal/abort-race';
import { type Backoff, createBackoff } from '../internal/backoff';
import { monotonicTimerClock, scheduleAt, sleep } from '../internal/timers';
import {
  isolateSubprocessObserver,
  type RunningSubprocessAttempt,
  resolveSubprocessCommandSpec,
  spawnSubprocessAttempt,
} from './managed-subprocess-attempt';
import {
  ManagedSubprocessError,
  type ManagedSubprocessHandle,
  type ParsedManagedSubprocessCommandSpec,
  type ParsedManagedSubprocessConfig,
} from './managed-subprocess-contract';
import { waitForSubprocessReadiness } from './managed-subprocess-readiness';
import {
  ManagedSubprocessActivityBridge,
  ManagedSubprocessCrashTracker,
  ManagedSubprocessStateStore,
} from './managed-subprocess-state';

interface SupervisorGeneration {
  readonly generation: number;
  readonly startContext: ManagedResourceContext;
  readonly supervisionAbort: AbortController;
  readonly forceAbort: AbortController;
  readonly completion: PromiseWithResolvers<void>;
  readonly backoff: Backoff;
  readonly activity: ManagedSubprocessActivityBridge;
  readonly crashTracker: ManagedSubprocessCrashTracker;
  attempt: number;
  stopping: boolean;
  stopped: boolean;
  activeAttempt?: RunningSubprocessAttempt;
  pendingLaunch?: Promise<void>;
  readyPromise?: Promise<void>;
  supervisionLoop?: Promise<void>;
  stopPromise?: Promise<void>;
  stabilityTimer?: ReturnType<typeof setTimeout>;
}

/** In-process supervisor for one {@link managedSubprocessResource}. */
export class ManagedSubprocessSupervisor {
  private readonly store: ManagedSubprocessStateStore;
  private activeGeneration?: SupervisorGeneration;
  readonly handle: ManagedSubprocessHandle;

  constructor(private readonly config: ParsedManagedSubprocessConfig) {
    this.store = new ManagedSubprocessStateStore(config);
    this.handle = this.store.handle;
  }

  private isInactive(gen: SupervisorGeneration): boolean {
    return (
      gen !== this.activeGeneration || gen.stopping || gen.supervisionAbort.signal.aborted
    );
  }

  private clearStabilityTimer(gen: SupervisorGeneration): void {
    if (gen.stabilityTimer !== undefined) {
      clearTimeout(gen.stabilityTimer);
      gen.stabilityTimer = undefined;
    }
  }

  private recordAttemptExitOnce(
    gen: SupervisorGeneration,
    attempt: RunningSubprocessAttempt | undefined,
  ): void {
    if (!attempt || attempt.exitRecorded || gen !== this.activeGeneration) return;
    const exit = attempt.getExit();
    if (!exit) return;
    attempt.exitRecorded = true;
    this.store.recordExit(exit.exitCode, exit.signal);
  }

  private armStabilityTimer(
    gen: SupervisorGeneration,
    attempt: RunningSubprocessAttempt,
  ): void {
    this.clearStabilityTimer(gen);
    const timer = setTimeout(() => {
      if (
        gen !== this.activeGeneration ||
        gen.stopping ||
        gen.activeAttempt !== attempt ||
        attempt.isExited()
      ) {
        return;
      }
      gen.stabilityTimer = undefined;
      gen.backoff.reset();
      gen.crashTracker.resetConsecutive();
      this.store.consecutiveFailures = 0;
      this.store.publish();
    }, this.config.crashLoop.stableAfterMs);
    timer.unref?.();
    gen.stabilityTimer = timer;
  }

  private launchAttempt(
    gen: SupervisorGeneration,
    spec: ParsedManagedSubprocessCommandSpec,
  ): RunningSubprocessAttempt {
    gen.attempt += 1;
    const running = spawnSubprocessAttempt({
      config: this.config,
      generation: gen.generation,
      attempt: gen.attempt,
      spec,
      forceSignal: gen.forceAbort.signal,
      onPid: (pid, attempt) => {
        if (
          gen === this.activeGeneration &&
          !gen.stopping &&
          gen.activeAttempt === attempt
        ) {
          this.store.pid = pid;
          this.store.publish();
        }
      },
    });
    gen.activeAttempt = running;
    return running;
  }

  private openBreaker(gen: SupervisorGeneration, cause: unknown): void {
    this.clearStabilityTimer(gen);
    this.store.state = 'failed';
    this.store.pid = null;
    this.store.breakerOpen = true;
    this.store.publish();
    gen.activity.settle('fail');
    gen.startContext.reportHealth('unhealthy');
    gen.completion.reject(
      new ManagedSubprocessError(
        'CRASH_LOOP_OPEN',
        `Managed subprocess "${this.config.id}" exceeded crash-loop limit (${this.config.crashLoop.maxRestarts} restarts within ${this.config.crashLoop.windowMs}ms)`,
        cause !== undefined ? { cause } : undefined,
      ),
    );
  }

  private recordFailureAndCheckBreaker(
    gen: SupervisorGeneration,
    cause: unknown,
  ): boolean {
    const tripped = gen.crashTracker.recordFailure(gen.startContext.now());
    this.store.consecutiveFailures = gen.crashTracker.consecutiveFailures;
    if (tripped) this.openBreaker(gen, cause);
    return tripped;
  }

  private markRunning(gen: SupervisorGeneration, pid: number): void {
    this.store.pid = pid;
    this.store.state = 'running';
    this.store.readyAt = new Date().toISOString();
    this.store.publish();
    gen.activity.transition('running', 'active');
    gen.startContext.reportHealth('healthy');
  }

  private finalizeFailedStartup(gen: SupervisorGeneration): void {
    gen.stopped = true;
    if (this.activeGeneration === gen) {
      this.store.pid = null;
      this.store.state = 'failed';
      this.store.publish();
      this.activeGeneration = undefined;
    }
    gen.activity.settle('fail');
    gen.startContext.reportHealth('unhealthy');
  }

  private async cleanupFailedAttempt(
    gen: SupervisorGeneration,
    attempt: RunningSubprocessAttempt | undefined,
    forceNow: boolean,
  ): Promise<void> {
    if (!attempt || gen.stopPromise) return;
    await attempt.stop(forceNow).catch((cleanupError) => {
      isolateSubprocessObserver(cleanupError, this.config.onError);
    });
    this.recordAttemptExitOnce(gen, attempt);
  }

  private async superviseAfterReady(
    gen: SupervisorGeneration,
    initialAttempt: RunningSubprocessAttempt,
  ): Promise<void> {
    let current: RunningSubprocessAttempt | undefined = initialAttempt;
    let pendingFailureCause: unknown;
    for (;;) {
      let failureCause = pendingFailureCause;
      pendingFailureCause = undefined;
      if (current) {
        const exit = await current.settledExit;
        if (this.isInactive(gen)) return;
        this.clearStabilityTimer(gen);
        this.recordAttemptExitOnce(gen, current);
        this.store.pid = null;
        failureCause = exit.error;
        current = undefined;
      }

      if (this.recordFailureAndCheckBreaker(gen, failureCause)) return;

      this.store.restarts += 1;
      this.store.state = 'restarting';
      this.store.pid = null;
      this.store.publish();
      gen.startContext.reportHealth('degraded');
      gen.activity.transition('restarting', 'queued');

      try {
        await sleep(gen.backoff.next(), gen.supervisionAbort.signal);
      } catch {
        return;
      }
      if (this.isInactive(gen)) return;

      gen.activity.transition('restarting', 'active');
      let respawned: RunningSubprocessAttempt | undefined;
      try {
        const spec = await raceAbort(
          resolveSubprocessCommandSpec(this.config.command, {
            ...gen.startContext,
            signal: gen.supervisionAbort.signal,
          }),
          gen.supervisionAbort.signal,
        );
        if (this.isInactive(gen)) return;
        respawned = this.launchAttempt(gen, spec);
        const pid = await waitForSubprocessReadiness({
          id: this.config.id,
          generation: gen.generation,
          target: respawned,
          ...(this.config.readiness !== undefined && {
            readiness: this.config.readiness,
          }),
          signal: gen.supervisionAbort.signal,
          now: () => gen.startContext.now(),
        });
        if (this.isInactive(gen)) {
          await this.cleanupFailedAttempt(gen, respawned, gen.forceAbort.signal.aborted);
          return;
        }
        this.markRunning(gen, pid);
        this.armStabilityTimer(gen, respawned);
        current = respawned;
      } catch (error) {
        await this.cleanupFailedAttempt(
          gen,
          respawned,
          gen.stopping ? gen.forceAbort.signal.aborted : true,
        );
        if (gen === this.activeGeneration && !gen.stopping) {
          this.store.pid = null;
        }
        if (this.isInactive(gen)) return;
        isolateSubprocessObserver(error, this.config.onError);
        pendingFailureCause = error;
      }
    }
  }

  private finalizeAbortedStartup(gen: SupervisorGeneration): void {
    if (gen.stopPromise) return;
    gen.stopped = true;
    gen.activity.settle('complete');
    if (this.activeGeneration === gen) {
      this.store.pid = null;
      this.store.state = 'stopped';
      this.store.publish();
      this.activeGeneration = undefined;
    }
  }

  async start(context: ManagedResourceContext): Promise<{
    readonly value: ManagedSubprocessHandle;
    readonly ready: Promise<void>;
    readonly completion: Promise<void>;
  }> {
    if (this.activeGeneration && !this.activeGeneration.stopped) {
      throw new ManagedSubprocessError(
        'ALREADY_STARTED',
        `Managed subprocess "${this.config.id}" is already started`,
      );
    }
    context.signal.throwIfAborted();

    const generation = this.store.beginGeneration();
    const completion = Promise.withResolvers<void>();
    void completion.promise.catch(() => undefined);
    const gen: SupervisorGeneration = {
      generation,
      startContext: context,
      supervisionAbort: new AbortController(),
      forceAbort: new AbortController(),
      completion,
      backoff: createBackoff(this.config.backoff),
      activity: new ManagedSubprocessActivityBridge(
        this.config.activity,
        this.config.onError,
      ),
      crashTracker: new ManagedSubprocessCrashTracker(this.config.crashLoop),
      attempt: 0,
      stopping: false,
      stopped: false,
    };
    this.activeGeneration = gen;
    context.reportHealth('degraded');
    this.store.publish();
    gen.activity.open();

    const launchWork = (async (): Promise<RunningSubprocessAttempt> => {
      const launchLink = linkAbortSignals(context.signal, gen.supervisionAbort.signal);
      try {
        let spec: ParsedManagedSubprocessCommandSpec;
        try {
          spec = await raceAbort(
            resolveSubprocessCommandSpec(this.config.command, {
              ...context,
              signal: launchLink.signal,
            }),
            launchLink.signal,
          );
        } catch (error) {
          if (launchLink.signal.aborted) throw abortReason(launchLink.signal);
          throw new ManagedSubprocessError(
            'COMMAND_FAILED',
            `Managed subprocess "${this.config.id}" command specification failed`,
            { cause: error },
          );
        }
        if (gen !== this.activeGeneration || gen.stopping || launchLink.signal.aborted) {
          throw launchLink.signal.aborted
            ? abortReason(launchLink.signal)
            : new Error(`Managed subprocess "${this.config.id}" startup was interrupted`);
        }
        return this.launchAttempt(gen, spec);
      } finally {
        launchLink.release();
      }
    })();
    gen.pendingLaunch = launchWork.then(
      () => undefined,
      () => undefined,
    );

    let initialAttempt: RunningSubprocessAttempt;
    try {
      initialAttempt = await launchWork;
    } catch (error) {
      if (context.signal.aborted || gen.stopping) {
        this.finalizeAbortedStartup(gen);
      } else {
        this.finalizeFailedStartup(gen);
      }
      throw error;
    }

    const ready = (async () => {
      const readyLink = linkAbortSignals(context.signal, gen.supervisionAbort.signal);
      try {
        const pid = await waitForSubprocessReadiness({
          id: this.config.id,
          generation: gen.generation,
          target: initialAttempt,
          ...(this.config.readiness !== undefined && {
            readiness: this.config.readiness,
          }),
          signal: readyLink.signal,
          now: () => context.now(),
        });
        if (gen !== this.activeGeneration || gen.stopping || context.signal.aborted) {
          await this.cleanupFailedAttempt(
            gen,
            initialAttempt,
            gen.forceAbort.signal.aborted,
          );
          this.finalizeAbortedStartup(gen);
          throw context.signal.aborted
            ? abortReason(context.signal)
            : new Error(`Managed subprocess "${this.config.id}" startup was interrupted`);
        }
        this.markRunning(gen, pid);
        gen.supervisionLoop = this.superviseAfterReady(gen, initialAttempt).catch(
          (loopError) => {
            isolateSubprocessObserver(loopError, this.config.onError);
          },
        );
      } catch (error) {
        await this.cleanupFailedAttempt(
          gen,
          initialAttempt,
          gen.stopping ? gen.forceAbort.signal.aborted : true,
        );
        if (context.signal.aborted || gen.stopping) {
          this.finalizeAbortedStartup(gen);
          throw error;
        }
        this.finalizeFailedStartup(gen);
        throw error;
      } finally {
        readyLink.release();
      }
    })();
    void ready.catch(() => undefined);
    gen.readyPromise = ready;

    return {
      value: this.handle,
      ready,
      completion: gen.completion.promise,
    };
  }

  /** Halt restart/backoff timers without terminating a live subprocess while dependants drain. */
  stopAdmission(): void {
    const gen = this.activeGeneration;
    if (!gen) return;
    gen.stopping = true;
    this.clearStabilityTimer(gen);
    gen.supervisionAbort.abort();
  }

  /** Stop the active subprocess cleanly, clamping grace to `context.deadlineAt` when tighter. */
  async close(context: ManagedResourceContext): Promise<void> {
    await this.stopGeneration(context, false);
  }

  /** Immediately escalate the active subprocess group to `SIGKILL` and await settlement. */
  async force(context: ManagedResourceContext): Promise<void> {
    await this.stopGeneration(context, true);
  }

  private async stopGeneration(
    context: ManagedResourceContext,
    forceNow: boolean,
  ): Promise<void> {
    const gen = this.activeGeneration;
    if (!gen) return;
    gen.stopping = true;
    this.clearStabilityTimer(gen);
    gen.supervisionAbort.abort();

    const remaining =
      context.deadlineAt !== undefined
        ? Math.max(0, Math.floor(context.deadlineAt - context.now()))
        : undefined;
    if (
      forceNow ||
      context.signal.aborted ||
      (remaining !== undefined && remaining <= 0)
    ) {
      gen.forceAbort.abort();
    }

    let deadlineTimer: { cancel(): void } | undefined;
    const onSignalAbort = () => gen.forceAbort.abort();
    if (!gen.forceAbort.signal.aborted) {
      context.signal.addEventListener('abort', onSignalAbort, { once: true });
      if (remaining !== undefined && remaining > 0) {
        deadlineTimer = scheduleAt(
          monotonicTimerClock,
          monotonicTimerClock.now() + remaining,
          () => gen.forceAbort.abort(),
        );
      }
    }

    if (!gen.stopPromise) {
      if (this.store.state !== 'stopped' && this.store.state !== 'failed') {
        this.store.state = 'stopping';
        this.store.publish();
      }
      gen.stopPromise = (async () => {
        let stopError: unknown;
        try {
          if (gen.pendingLaunch) await gen.pendingLaunch;
          const active = gen.activeAttempt;
          if (active) {
            try {
              await active.stop(gen.forceAbort.signal.aborted);
            } catch (error) {
              stopError = error;
            }
            this.recordAttemptExitOnce(gen, active);
          }
          if (gen.readyPromise) await gen.readyPromise.catch(() => undefined);
          if (gen.supervisionLoop) await gen.supervisionLoop;
        } finally {
          gen.activity.settle(stopError !== undefined ? 'fail' : 'complete');
          gen.stopped = stopError === undefined;
          this.store.pid = null;
          this.store.state = stopError !== undefined ? 'failed' : 'stopped';
          this.store.publish();
          if (this.activeGeneration === gen && stopError === undefined) {
            this.activeGeneration = undefined;
          }
        }
        if (stopError !== undefined) throw stopError;
      })();
      void gen.stopPromise.catch(() => undefined);
    }

    try {
      await gen.stopPromise;
    } finally {
      deadlineTimer?.cancel();
      context.signal.removeEventListener('abort', onSignalAbort);
    }
  }
}
