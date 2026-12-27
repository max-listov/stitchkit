import { z } from 'zod';
import type { ActivityProjection } from '../application/activity';
import type {
  ManagedResource,
  ManagedResourceContext,
  ManagedResourceDependency,
} from '../application/resource';
import type { BackoffPolicy } from '../internal/backoff';
import { MAX_TIMER_MS } from '../internal/timers';
import {
  COMMAND_CLEANUP_TIMEOUT_MS,
  MAX_COMMAND_CLEANUP_TIMEOUT_MS,
  MAX_COMMAND_STOP_GRACE_MS,
  NATIVE_COMMAND_ENV_POLICIES,
  NATIVE_COMMAND_STOP_SIGNALS,
} from './contract';

/** Canonical default activity stages published by {@link managedSubprocessResource}. */
export const MANAGED_SUBPROCESS_ACTIVITY_STAGES = [
  'starting',
  'running',
  'restarting',
] as const;

/** Default stage union for a managed subprocess activity projection. */
export type ManagedSubprocessActivityStage =
  (typeof MANAGED_SUBPROCESS_ACTIVITY_STAGES)[number];

/** Stage mapping used when publishing subprocess lifecycle into a custom {@link ActivityProjection}. */
export interface ManagedSubprocessActivityStages<
  TStage extends string = ManagedSubprocessActivityStage,
> {
  /** Stage reported while the initial subprocess starts and awaits readiness. */
  readonly starting: TStage;
  /** Stage reported while the subprocess has passed readiness and is running. */
  readonly running: TStage;
  /** Stage reported while waiting on backoff (`queued`) or respawning (`active`). */
  readonly restarting: TStage;
}

/** Binding between a managed subprocess resource and a custom-stage {@link ActivityProjection}. */
export interface ManagedSubprocessActivityConfig<
  TStage extends string = ManagedSubprocessActivityStage,
> {
  /** Application activity projection receiving the subprocess lifecycle token. */
  readonly projection: ActivityProjection<TStage>;
  /**
   * Required explicit stage mapping when passing the object form; for projections that already
   * declare {@link MANAGED_SUBPROCESS_ACTIVITY_STAGES}, pass the projection directly as `activity`.
   */
  readonly stages: ManagedSubprocessActivityStages<NoInfer<TStage>>;
}

/** Closed lifecycle state vocabulary for a managed subprocess resource. */
export const ManagedSubprocessStateSchema = z.enum([
  'idle',
  'starting',
  'running',
  'restarting',
  'stopping',
  'stopped',
  'failed',
]);

/** Lifecycle state of a managed subprocess resource. */
export type ManagedSubprocessState = z.infer<typeof ManagedSubprocessStateSchema>;

/** Observed exit record of the most recent subprocess leader exit. */
export const ManagedSubprocessExitSchema = z
  .strictObject({
    exitCode: z.number().int().nullable(),
    signal: z.string().nullable(),
    at: z.iso.datetime({ offset: true }),
  })
  .readonly();

/** Observed exit record of a managed subprocess. */
export type ManagedSubprocessExit = z.infer<typeof ManagedSubprocessExitSchema>;

/** Immutable observable snapshot of a managed subprocess resource. */
export const ManagedSubprocessSnapshotSchema = z
  .strictObject({
    id: z.string().min(1),
    state: ManagedSubprocessStateSchema,
    /**
     * Process-group leader PID reported by `streamNativeCommand` (`onLeaderStarted`).
     * Under mandatory `ownerLoss: 'terminate'`, this is the package guard leading the child's
     * process group rather than necessarily the inner target binary PID.
     */
    pid: z.number().int().positive().nullable(),
    generation: z.number().int().nonnegative(),
    restarts: z.number().int().nonnegative(),
    consecutiveFailures: z.number().int().nonnegative(),
    breakerOpen: z.boolean(),
    startedAt: z.iso.datetime({ offset: true }).nullable(),
    readyAt: z.iso.datetime({ offset: true }).nullable(),
    lastExit: ManagedSubprocessExitSchema.nullable(),
  })
  .readonly();

/** Observable snapshot returned by {@link ManagedSubprocessHandle.getSnapshot}. */
export type ManagedSubprocessSnapshot = z.infer<typeof ManagedSubprocessSnapshotSchema>;

/** Closed error code vocabulary for {@link ManagedSubprocessError}. */
export const ManagedSubprocessErrorCodeSchema = z.enum([
  'STARTUP_EXITED',
  'READINESS_TIMEOUT',
  'CRASH_LOOP_OPEN',
  'ALREADY_STARTED',
  'COMMAND_FAILED',
]);

/** Error code on {@link ManagedSubprocessError}. */
export type ManagedSubprocessErrorCode = z.infer<typeof ManagedSubprocessErrorCodeSchema>;

const MANAGED_SUBPROCESS_ERROR_BRAND = Symbol.for('stitchkit.ManagedSubprocessError');

/** Typed error thrown by {@link managedSubprocessResource} on startup, readiness or breaker failure. */
export class ManagedSubprocessError extends Error {
  readonly name = 'ManagedSubprocessError';
  readonly code: ManagedSubprocessErrorCode;

  constructor(code: ManagedSubprocessErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = ManagedSubprocessErrorCodeSchema.parse(code);
    Object.defineProperty(this, MANAGED_SUBPROCESS_ERROR_BRAND, { value: true });
  }

  /** Cross-chunk predicate that rejects prototype-delegated fakes (`Object.create`). */
  static is(error: unknown): error is ManagedSubprocessError {
    return (
      typeof error === 'object' &&
      error !== null &&
      Object.hasOwn(error, MANAGED_SUBPROCESS_ERROR_BRAND)
    );
  }

  /** Brand-backed `instanceof` across bundler chunk splits. */
  static [Symbol.hasInstance](value: unknown): boolean {
    return ManagedSubprocessError.is(value);
  }
}

const SUPERVISOR_OWNED_COMMAND_KEYS = new Set<string>([
  'group',
  'ownerLoss',
  'descendants',
  'stdio',
  'signal',
  'timeoutMs',
  'capture',
  'onOutput',
  'stop',
  'cleanupTimeoutMs',
  'drainTimeoutMs',
  'onLeaderStarted',
  'onLeaderSettled',
]);

function unknownCommandKeyMessage(keys: readonly PropertyKey[]): string {
  return keys
    .map((key) => {
      const name = String(key);
      return SUPERVISOR_OWNED_COMMAND_KEYS.has(name)
        ? `managedSubprocessResource owns command option "${name}"`
        : `Unknown managedSubprocessResource command option "${name}"`;
    })
    .join('; ');
}

/** Schema for the command specification launched by {@link managedSubprocessResource}. */
export const ManagedSubprocessCommandSpecSchema = z.strictObject(
  {
    executable: z.string().min(1),
    args: z.array(z.string()).default([]),
    cwd: z.string().min(1).optional(),
    env: z.record(z.string(), z.string()).optional(),
    envPolicy: z.enum(NATIVE_COMMAND_ENV_POLICIES).default('declared-only'),
    /** As `rights` of `runNativeCommand`: without what macOS allowed the service. */
    rights: z.enum(['own']).optional(),
  },
  {
    error: (issue) =>
      issue.code === 'unrecognized_keys'
        ? unknownCommandKeyMessage(issue.keys)
        : undefined,
  },
);

/** Process command specification accepted by {@link managedSubprocessResource}. */
export type ManagedSubprocessCommandSpec = z.input<
  typeof ManagedSubprocessCommandSpecSchema
>;
export type ParsedManagedSubprocessCommandSpec = z.output<
  typeof ManagedSubprocessCommandSpecSchema
>;

/** Schema for graceful stop policy on a managed subprocess resource. */
export const ManagedSubprocessStopPolicySchema = z.strictObject({
  /**
   * Which process receives the initial graceful signal before the post-grace group `SIGKILL`.
   * Defaults to `'leader'` so the package owner-loss guard stays alive throughout `graceMs`,
   * forwards the signal to the target, and still guarantees parent-`SIGKILL` cleanup.
   */
  target: z.enum(['leader', 'group']).default('leader'),
  signal: z.enum(NATIVE_COMMAND_STOP_SIGNALS).default('SIGTERM'),
  graceMs: z.number().int().nonnegative().max(MAX_COMMAND_STOP_GRACE_MS).default(5_000),
});

/** Stop policy for {@link managedSubprocessResource}. */
export type ManagedSubprocessStopPolicy = z.input<
  typeof ManagedSubprocessStopPolicySchema
>;
export type ParsedManagedSubprocessStopPolicy = z.output<
  typeof ManagedSubprocessStopPolicySchema
>;

/** Schema for crash-loop breaker thresholds on a managed subprocess resource. */
export const ManagedSubprocessCrashLoopPolicySchema = z.strictObject({
  /** Maximum unexpected exits / failed respawns tolerated before opening the breaker (`0` disables restarts). */
  maxRestarts: z.number().int().nonnegative().max(10_000).default(5),
  /** Monotonic sliding window in ms for counting unexpected exits and failed respawns. Default `60_000`. */
  windowMs: z.number().int().positive().max(MAX_TIMER_MS).default(60_000),
  /** Running duration in ms after passing readiness before backoff and consecutive failures reset. Default `30_000`. */
  stableAfterMs: z.number().int().positive().max(MAX_TIMER_MS).default(30_000),
});

/** Crash-loop breaker policy for {@link managedSubprocessResource}. */
export type ManagedSubprocessCrashLoopPolicy = z.input<
  typeof ManagedSubprocessCrashLoopPolicySchema
>;
export type ParsedManagedSubprocessCrashLoopPolicy = z.output<
  typeof ManagedSubprocessCrashLoopPolicySchema
>;

/** Context handed to each invocation of {@link ManagedSubprocessReadinessConfig.probe}. */
export interface ManagedSubprocessReadinessProbeContext {
  /** Group-leader PID observed via `onLeaderStarted` (guard PID under `ownerLoss: 'terminate'`). */
  readonly pid: number;
  /** 1-based resource generation counter (increments on `application.restart`). */
  readonly generation: number;
  /** 1-based subprocess launch attempt within the current generation. */
  readonly attempt: number;
  /** Aborts when `probeTimeoutMs`, overall `timeoutMs`, early exit, or shutdown cancels the check. */
  readonly signal: AbortSignal;
}

/** Readiness probe configuration evaluated before `start()` resolves `ready` and after each restart. */
export interface ManagedSubprocessReadinessConfig {
  /**
   * Return `true` once the subprocess is ready to serve (for example accepting on a Unix socket).
   * Returning `false` or throwing retries until `timeoutMs`, keeping the last thrown error as cause.
   */
  readonly probe: (
    context: ManagedSubprocessReadinessProbeContext,
  ) => boolean | Promise<boolean>;
  /** Overall deadline in ms for the subprocess to pass readiness. Default `15_000`. */
  readonly timeoutMs?: number;
  /** Delay in ms between sequential readiness probe attempts. Default `100`. */
  readonly intervalMs?: number;
  /** Deadline in ms for one `probe` invocation (clamped to remaining overall budget). Default `Math.min(5_000, timeoutMs)`. */
  readonly probeTimeoutMs?: number;
}

export const ManagedSubprocessReadinessOptionsSchema = z.strictObject({
  probe: z.custom<ManagedSubprocessReadinessConfig['probe']>(
    (v) => typeof v === 'function',
    {
      message: 'readiness.probe must be a function',
    },
  ),
  timeoutMs: z.number().int().positive().max(MAX_TIMER_MS).default(15_000),
  intervalMs: z.number().int().positive().max(MAX_TIMER_MS).default(100),
  probeTimeoutMs: z.number().int().positive().max(MAX_TIMER_MS).optional(),
});

export interface ParsedManagedSubprocessReadiness {
  readonly probe: ManagedSubprocessReadinessConfig['probe'];
  readonly timeoutMs: number;
  readonly intervalMs: number;
  readonly probeTimeoutMs: number;
}

/** Binary output chunk delivered from the concurrently drained `stdout` / `stderr` pipes. */
export interface ManagedSubprocessOutputChunk {
  /** Pipe that produced this chunk. */
  readonly stream: 'stdout' | 'stderr';
  /** Raw bytes from the subprocess pipe (never mangled by per-chunk text decoding). */
  readonly bytes: Uint8Array;
  /** 1-based resource generation counter. */
  readonly generation: number;
  /** 1-based subprocess launch attempt within the current generation. */
  readonly attempt: number;
}

/** Live handle published by {@link managedSubprocessResource} and read via `context.use(...)`. */
export interface ManagedSubprocessHandle {
  readonly id: string;
  /** Current immutable snapshot of the managed subprocess. */
  getSnapshot(): ManagedSubprocessSnapshot;
  /** Subscribe to subsequent state snapshots; returns an unsubscribe function. */
  subscribe(listener: (snapshot: ManagedSubprocessSnapshot) => void): () => void;
}

/** Managed application resource owning one in-process supervised child subprocess. */
export interface ManagedSubprocessResource extends ManagedResource {
  start(context: ManagedResourceContext): Promise<{
    readonly value: ManagedSubprocessHandle;
    readonly ready: Promise<void>;
    readonly completion: Promise<void>;
  }>;
}

/** Configuration for {@link managedSubprocessResource}. */
export interface ManagedSubprocessResourceConfig<
  TStage extends string = ManagedSubprocessActivityStage,
> {
  /** Unique resource id inside `createApplication`. */
  readonly id: string;
  /**
   * Static command specification or per-launch factory receiving the resource context so the
   * subprocess can read dependency values (`context.use(...)`) at startup and on respawn.
   */
  readonly command:
    | ManagedSubprocessCommandSpec
    | ((
        context: ManagedResourceContext,
      ) => ManagedSubprocessCommandSpec | Promise<ManagedSubprocessCommandSpec>);
  /** Optional resource dependencies forwarded to `createApplication`. */
  readonly dependsOn?: readonly ManagedResourceDependency[];
  /** Whether application readiness requires this resource to be healthy. Default `true`. */
  readonly required?: boolean;
  /** Optional readiness probe gating startup readiness and post-crash recovery. */
  readonly readiness?: ManagedSubprocessReadinessConfig;
  /** Exponential backoff policy between crash restarts. Default `{ minDelayMs: 250, maxDelayMs: 30_000, jitter: 0.2 }`. */
  readonly backoff?: BackoffPolicy;
  /** Crash-loop breaker policy (sliding monotonic window + consecutive failure ceiling + stability reset). */
  readonly crashLoop?: ManagedSubprocessCrashLoopPolicy;
  /** Graceful signal and grace duration before escalating to process-group `SIGKILL`. */
  readonly stop?: ManagedSubprocessStopPolicy;
  /** Bound in ms for open inherited pipes to close after leader exit. Default `1_000`. */
  readonly drainTimeoutMs?: number;
  /** Bound in ms for process-group cleanup after signalling. Default `COMMAND_CLEANUP_TIMEOUT_MS`. */
  readonly cleanupTimeoutMs?: number;
  /** Optional application `ActivityProjection` (directly with default stages, or with an explicit stage map). */
  readonly activity?:
    | ActivityProjection<ManagedSubprocessActivityStage>
    | ManagedSubprocessActivityConfig<TStage>;
  /** Optional output observer receiving raw binary chunks from actively drained `stdout`/`stderr`. */
  readonly onOutput?: (chunk: ManagedSubprocessOutputChunk) => void | Promise<void>;
  /** Optional observer invoked whenever the subprocess snapshot changes. */
  readonly onStateChange?: (snapshot: ManagedSubprocessSnapshot) => void;
  /** Optional observer invoked for isolated callback/probe/respawn errors. */
  readonly onError?: (error: unknown) => void;
}

export const DEFAULT_SUBPROCESS_BACKOFF: BackoffPolicy = {
  minDelayMs: 250,
  maxDelayMs: 30_000,
  jitter: 0.2,
};

export const ManagedSubprocessTimingOptionsSchema = z.strictObject({
  drainTimeoutMs: z.number().int().positive().max(MAX_TIMER_MS).default(1_000),
  cleanupTimeoutMs: z
    .number()
    .int()
    .positive()
    .max(MAX_COMMAND_CLEANUP_TIMEOUT_MS)
    .default(COMMAND_CLEANUP_TIMEOUT_MS),
});

export interface ResolvedActivityBinding {
  readonly projection: ActivityProjection<string>;
  readonly stages: ManagedSubprocessActivityStages<string>;
}

export interface ParsedManagedSubprocessConfig {
  readonly id: string;
  readonly command: ManagedSubprocessResourceConfig['command'];
  readonly dependsOn?: readonly ManagedResourceDependency[];
  readonly required?: boolean;
  readonly readiness?: ParsedManagedSubprocessReadiness;
  readonly backoff: BackoffPolicy;
  readonly crashLoop: ParsedManagedSubprocessCrashLoopPolicy;
  readonly stop: ParsedManagedSubprocessStopPolicy;
  readonly drainTimeoutMs: number;
  readonly cleanupTimeoutMs: number;
  readonly activity?: ResolvedActivityBinding;
  readonly onOutput?: ManagedSubprocessResourceConfig['onOutput'];
  readonly onStateChange?: ManagedSubprocessResourceConfig['onStateChange'];
  readonly onError?: ManagedSubprocessResourceConfig['onError'];
}
