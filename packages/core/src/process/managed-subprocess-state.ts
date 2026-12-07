import type { ActivityToken } from '../application/activity';
import { isolateSubprocessObserver } from './managed-subprocess-attempt';
import {
  type ManagedSubprocessActivityStage,
  type ManagedSubprocessExit,
  type ManagedSubprocessHandle,
  type ManagedSubprocessSnapshot,
  ManagedSubprocessSnapshotSchema,
  type ManagedSubprocessState,
  type ParsedManagedSubprocessConfig,
  type ParsedManagedSubprocessCrashLoopPolicy,
  type ResolvedActivityBinding,
} from './managed-subprocess-contract';

/** Monotonic sliding-window and consecutive-failure tracker for crash-loop breaker checks. */
export class ManagedSubprocessCrashTracker {
  private readonly timestamps: number[] = [];
  consecutiveFailures = 0;

  constructor(private readonly policy: ParsedManagedSubprocessCrashLoopPolicy) {}

  resetConsecutive(): void {
    this.consecutiveFailures = 0;
  }

  recordFailure(now: number): boolean {
    const cutoff = now - this.policy.windowMs;
    while (this.timestamps.length > 0 && (this.timestamps[0] ?? 0) < cutoff) {
      this.timestamps.shift();
    }
    this.timestamps.push(now);
    this.consecutiveFailures += 1;
    return (
      this.timestamps.length > this.policy.maxRestarts ||
      this.consecutiveFailures > this.policy.maxRestarts
    );
  }
}

/** Safe token bridge over an optional {@link ActivityProjection}; prevents terminal-token throws. */
export class ManagedSubprocessActivityBridge {
  private token?: ActivityToken;

  constructor(
    private readonly binding: ResolvedActivityBinding | undefined,
    private readonly onError?: (error: unknown) => void,
  ) {}

  open(): void {
    if (!this.binding) return;
    try {
      this.token = this.binding.projection.open(this.binding.stages.starting, 'active');
    } catch (error) {
      isolateSubprocessObserver(error, this.onError);
    }
  }

  transition(role: ManagedSubprocessActivityStage, state: 'active' | 'queued'): void {
    if (!this.binding || !this.token) return;
    try {
      this.binding.projection.transition(this.token, {
        stage: this.binding.stages[role],
        state,
      });
    } catch (error) {
      isolateSubprocessObserver(error, this.onError);
    }
  }

  settle(outcome: 'complete' | 'fail'): void {
    if (!this.binding || !this.token) return;
    const active = this.token;
    this.token = undefined;
    try {
      if (outcome === 'complete') this.binding.projection.complete(active);
      else this.binding.projection.fail(active);
    } catch (error) {
      isolateSubprocessObserver(error, this.onError);
    }
  }
}

/** Mutable state holder + frozen snapshot publication for {@link ManagedSubprocessSupervisor}. */
export class ManagedSubprocessStateStore {
  private readonly listeners = new Set<(snapshot: ManagedSubprocessSnapshot) => void>();
  state: ManagedSubprocessState = 'idle';
  pid: number | null = null;
  generation = 0;
  restarts = 0;
  consecutiveFailures = 0;
  breakerOpen = false;
  startedAt: string | null = null;
  readyAt: string | null = null;
  lastExit: ManagedSubprocessExit | null = null;
  readonly handle: ManagedSubprocessHandle;

  constructor(private readonly config: ParsedManagedSubprocessConfig) {
    this.handle = {
      id: config.id,
      getSnapshot: () => this.snapshot(),
      subscribe: (listener) => {
        this.listeners.add(listener);
        return () => {
          this.listeners.delete(listener);
        };
      },
    };
  }

  snapshot(): ManagedSubprocessSnapshot {
    return Object.freeze(
      ManagedSubprocessSnapshotSchema.parse({
        id: this.config.id,
        state: this.state,
        pid: this.pid,
        generation: this.generation,
        restarts: this.restarts,
        consecutiveFailures: this.consecutiveFailures,
        breakerOpen: this.breakerOpen,
        startedAt: this.startedAt,
        readyAt: this.readyAt,
        lastExit: this.lastExit,
      }),
    );
  }

  publish(): void {
    const current = this.snapshot();
    if (this.config.onStateChange) {
      try {
        this.config.onStateChange(current);
      } catch (error) {
        isolateSubprocessObserver(error, this.config.onError);
      }
    }
    for (const listener of this.listeners) {
      try {
        listener(current);
      } catch (error) {
        isolateSubprocessObserver(error, this.config.onError);
      }
    }
  }

  beginGeneration(): number {
    this.generation += 1;
    this.state = 'starting';
    this.pid = null;
    this.restarts = 0;
    this.consecutiveFailures = 0;
    this.breakerOpen = false;
    this.startedAt = new Date().toISOString();
    this.readyAt = null;
    this.lastExit = null;
    return this.generation;
  }

  recordExit(exitCode: number | null, signal: string | null): void {
    this.lastExit = { exitCode, signal, at: new Date().toISOString() };
  }
}
