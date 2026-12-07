import { z } from 'zod';
import type { ActivityProjection } from '../application/activity';
import type { ManagedResourceContext } from '../application/resource';
import { BackoffPolicySchema } from '../internal/backoff';
import {
  DEFAULT_SUBPROCESS_BACKOFF,
  type ManagedSubprocessActivityConfig,
  type ManagedSubprocessActivityStage,
  type ManagedSubprocessActivityStages,
  ManagedSubprocessCommandSpecSchema,
  ManagedSubprocessCrashLoopPolicySchema,
  type ManagedSubprocessHandle,
  ManagedSubprocessReadinessOptionsSchema,
  type ManagedSubprocessResource,
  type ManagedSubprocessResourceConfig,
  ManagedSubprocessStopPolicySchema,
  ManagedSubprocessTimingOptionsSchema,
  type ParsedManagedSubprocessConfig,
  type ParsedManagedSubprocessReadiness,
  type ResolvedActivityBinding,
} from './managed-subprocess-contract';
import { ManagedSubprocessSupervisor } from './managed-subprocess-supervisor';

const RESOURCE_CONFIG_KEY_MAP: Record<keyof ManagedSubprocessResourceConfig, true> = {
  id: true,
  command: true,
  dependsOn: true,
  required: true,
  readiness: true,
  backoff: true,
  crashLoop: true,
  stop: true,
  drainTimeoutMs: true,
  cleanupTimeoutMs: true,
  activity: true,
  onOutput: true,
  onStateChange: true,
  onError: true,
};
const KNOWN_RESOURCE_CONFIG_KEYS = new Set<string>(Object.keys(RESOURCE_CONFIG_KEY_MAP));

function isActivityProjectionLike(value: unknown): value is ActivityProjection<string> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'open' in value &&
    typeof value.open === 'function' &&
    'transition' in value &&
    typeof value.transition === 'function' &&
    'complete' in value &&
    typeof value.complete === 'function' &&
    'fail' in value &&
    typeof value.fail === 'function' &&
    'getSnapshot' in value &&
    typeof value.getSnapshot === 'function'
  );
}

function resolveActivityBinding<TStage extends string>(
  input:
    | ActivityProjection<ManagedSubprocessActivityStage>
    | ManagedSubprocessActivityConfig<TStage>
    | undefined,
): ResolvedActivityBinding | undefined {
  if (input === undefined) return undefined;
  let projection: ActivityProjection<string>;
  let stages: ManagedSubprocessActivityStages<string>;
  if (isActivityProjectionLike(input)) {
    projection = input;
    stages = { starting: 'starting', running: 'running', restarting: 'restarting' };
  } else {
    const parsedObj = z
      .strictObject({
        projection: z.unknown(),
        stages: z.strictObject({
          starting: z.string().min(1),
          running: z.string().min(1),
          restarting: z.string().min(1),
        }),
      })
      .parse(input);
    if (!isActivityProjectionLike(parsedObj.projection)) {
      throw new TypeError(
        'managedSubprocessResource: activity.projection must be an ActivityProjection',
      );
    }
    projection = parsedObj.projection;
    stages = parsedObj.stages;
  }
  const declared = new Set(projection.getSnapshot().stages.map((entry) => entry.id));
  for (const [role, stageId] of Object.entries(stages)) {
    if (!declared.has(stageId)) {
      throw new Error(
        `[stitchkit] managedSubprocessResource: activity projection is missing declared stage "${stageId}" for "${role}"`,
      );
    }
  }
  return { projection, stages };
}

function parseManagedSubprocessConfig<TStage extends string>(
  config: ManagedSubprocessResourceConfig<TStage>,
): ParsedManagedSubprocessConfig {
  if (typeof config !== 'object' || config === null) {
    throw new TypeError('managedSubprocessResource: config must be an object');
  }
  for (const key of Object.keys(config)) {
    if (!KNOWN_RESOURCE_CONFIG_KEYS.has(key)) {
      throw new Error(`[stitchkit] Unknown managedSubprocessResource option "${key}"`);
    }
  }
  const id = z.string().min(1).parse(config.id);
  if (config.dependsOn !== undefined && !Array.isArray(config.dependsOn)) {
    throw new TypeError('managedSubprocessResource: dependsOn must be an array');
  }
  if (config.required !== undefined && typeof config.required !== 'boolean') {
    throw new TypeError('managedSubprocessResource: required must be a boolean');
  }
  if (config.onOutput !== undefined && typeof config.onOutput !== 'function') {
    throw new TypeError('managedSubprocessResource: onOutput must be a function');
  }
  if (config.onStateChange !== undefined && typeof config.onStateChange !== 'function') {
    throw new TypeError('managedSubprocessResource: onStateChange must be a function');
  }
  if (config.onError !== undefined && typeof config.onError !== 'function') {
    throw new TypeError('managedSubprocessResource: onError must be a function');
  }
  const command =
    typeof config.command === 'function'
      ? config.command
      : ManagedSubprocessCommandSpecSchema.parse(config.command);
  const backoff = BackoffPolicySchema.parse(config.backoff ?? DEFAULT_SUBPROCESS_BACKOFF);
  const crashLoop = ManagedSubprocessCrashLoopPolicySchema.parse(config.crashLoop ?? {});
  const stop = ManagedSubprocessStopPolicySchema.parse(config.stop ?? {});
  const timing = ManagedSubprocessTimingOptionsSchema.parse({
    ...(config.drainTimeoutMs !== undefined && { drainTimeoutMs: config.drainTimeoutMs }),
    ...(config.cleanupTimeoutMs !== undefined && {
      cleanupTimeoutMs: config.cleanupTimeoutMs,
    }),
  });
  let readiness: ParsedManagedSubprocessReadiness | undefined;
  if (config.readiness !== undefined) {
    const parsed = ManagedSubprocessReadinessOptionsSchema.parse(config.readiness);
    readiness = {
      probe: parsed.probe,
      timeoutMs: parsed.timeoutMs,
      intervalMs: parsed.intervalMs,
      probeTimeoutMs: parsed.probeTimeoutMs ?? Math.min(5_000, parsed.timeoutMs),
    };
  }
  const activity = resolveActivityBinding(config.activity);
  return {
    id,
    command,
    ...(config.dependsOn !== undefined && { dependsOn: config.dependsOn }),
    ...(config.required !== undefined && { required: config.required }),
    ...(readiness !== undefined && { readiness }),
    backoff,
    crashLoop,
    stop,
    drainTimeoutMs: timing.drainTimeoutMs,
    cleanupTimeoutMs: timing.cleanupTimeoutMs,
    ...(activity !== undefined && { activity }),
    ...(config.onOutput !== undefined && { onOutput: config.onOutput }),
    ...(config.onStateChange !== undefined && { onStateChange: config.onStateChange }),
    ...(config.onError !== undefined && { onError: config.onError }),
  };
}

/**
 * Create a `ManagedResource` for `createApplication` that supervises one in-process sidecar
 * subprocess over `streamNativeCommand`.
 *
 * Enforces `group: 'own'`, `ownerLoss: 'terminate'` (so an abrupt `SIGKILL` of the parent
 * terminates the child group without orphans), `envPolicy: 'declared-only'` by default, active
 * concurrent draining of `stdout`/`stderr`, readiness gating before downstream resources start
 * or activate, exponential backoff with a monotonic sliding-window + consecutive-failure
 * crash-loop breaker, optional `ActivityProjection` publication, and deadline-bounded
 * process-group shutdown.
 */
export function managedSubprocessResource<
  TStage extends string = ManagedSubprocessActivityStage,
>(config: ManagedSubprocessResourceConfig<TStage>): ManagedSubprocessResource {
  const parsed = parseManagedSubprocessConfig(config);
  const supervisor = new ManagedSubprocessSupervisor(parsed);
  return {
    id: parsed.id,
    ...(parsed.dependsOn !== undefined && { dependsOn: parsed.dependsOn }),
    ...(parsed.required !== undefined && { required: parsed.required }),
    start(context: ManagedResourceContext): Promise<{
      readonly value: ManagedSubprocessHandle;
      readonly ready: Promise<void>;
      readonly completion: Promise<void>;
    }> {
      return supervisor.start(context);
    },
    activate() {
      // Initial readiness has already been proven before `start().ready` settled.
    },
    stopAdmission() {
      supervisor.stopAdmission();
    },
    drain() {
      supervisor.stopAdmission();
    },
    close(context: ManagedResourceContext) {
      return supervisor.close(context);
    },
    force(context: ManagedResourceContext) {
      return supervisor.force(context);
    },
  };
}
