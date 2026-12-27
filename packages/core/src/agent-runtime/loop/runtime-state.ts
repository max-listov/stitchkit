import { assertTimerMs } from '../../internal/deadline';
import { assertPositiveSafeInteger } from '../../internal/positive-integer';
import type { AgentToolSet } from '../../tools/agent-tools';
import type { AgentRuntimeEvent } from '../events';
import type { AgentRuntimeResult } from '../runtime-result';
import {
  createRuntimeAdmissionLanes,
  type RuntimeAdmissionLanes,
} from './admission-lanes';
import {
  type AgentSessionCoordinator,
  createAgentSessionCoordinator,
} from './coordinator';
import { type AgentInjectionRegistry, createAgentInjectionRegistry } from './injection';
import { createQuietWindowRegistry, type QuietWindowRegistry } from './quiet-window';
import { assertAgentRetryPolicy } from './retry-policy';
import { assertHmacSecret, assertToolApprovalSecret } from './run-approval-signature';
import { createRunExecutor } from './run-execution';
import type { RunExecutionInput } from './run-execution-state';
import { assertStepBarriers } from './run-step-barriers';
import { resolveIdleTimeoutMs } from './run-step-port';
import { DEFAULT_STEP_SPEND_TIMEOUT_MS } from './run-step-spend';
import { assertToolSwitchOffPolicy } from './run-tool-switch-off';
import type { AgentRuntimeAdmission, AgentRuntimeConfig } from './runtime';
import {
  createRuntimeAdmissionGate,
  type RuntimeAdmissionGate,
} from './runtime-admission-gate';

export interface RuntimeTicket {
  accepted: Promise<void>;
  admission: Promise<AgentRuntimeAdmission>;
  result: Promise<AgentRuntimeResult>;
}

/**
 * What every entry point of one runtime reads and writes.
 *
 * These were locals of the `createAgentRuntime` closure; they are one object now
 * so each phase (submit, recovery, control, close) names what it touches by
 * taking it, rather than by being written inside the scope that declares it.
 */
export interface AgentRuntimeState<CONTEXT, TOOLS extends AgentToolSet> {
  config: AgentRuntimeConfig<CONTEXT, TOOLS>;
  coordinator: AgentSessionCoordinator;
  /** Live tickets by conversation, then idempotency key, so a retry gets the same one. */
  tickets: Map<string, Map<string, RuntimeTicket>>;
  generateId(): string;
  now(): Date;
  admissionLanes: RuntimeAdmissionLanes;
  quietWindows: QuietWindowRegistry;
  gate: RuntimeAdmissionGate;
  injection?: AgentInjectionRegistry;
  publish(event: AgentRuntimeEvent): Promise<void>;
  executeRun(input: RunExecutionInput<CONTEXT>): Promise<AgentRuntimeResult>;
}

interface LoopLimits {
  checkpointEveryEvents: number;
  maxSteps: number;
  idleTimeoutMs?: number;
  maxDurationMs?: number;
  stepSpendTimeoutMs: number;
}

/** Defaults applied and every limit validated before the runtime exists. */
function resolveLoopLimits<CONTEXT, TOOLS extends AgentToolSet>(
  config: AgentRuntimeConfig<CONTEXT, TOOLS>,
): LoopLimits {
  const checkpointEveryEvents = config.loop?.checkpointEveryEvents ?? 20;
  const maxSteps = config.loop?.maxSteps ?? 50;
  // A default, because the alternative is "hang forever" and that is what a
  // consumer who configured nothing used to get.
  const idleTimeoutMs = resolveIdleTimeoutMs(config.loop?.idleTimeoutMs);
  const declaredMaxDurationMs = config.loop?.maxDurationMs;
  const maxDurationMs =
    declaredMaxDurationMs === null ? undefined : declaredMaxDurationMs;
  const stepSpendTimeoutMs = config.stepSpendTimeoutMs ?? DEFAULT_STEP_SPEND_TIMEOUT_MS;
  assertPositiveSafeInteger('checkpointEveryEvents', checkpointEveryEvents);
  assertPositiveSafeInteger('maxSteps', maxSteps);
  assertTimerMs('idleTimeoutMs', idleTimeoutMs);
  assertTimerMs('maxDurationMs', maxDurationMs);
  assertTimerMs('stepSpendTimeoutMs', stepSpendTimeoutMs);
  if (config.loop?.retry) assertAgentRetryPolicy('loop.retry', config.loop.retry);
  assertStepBarriers(config.loop?.stepBarriers);
  assertToolSwitchOffPolicy('loop.switchOffTool', config.loop?.switchOffTool);
  assertToolApprovalSecret(config.loop?.toolApprovalSecret);
  assertHmacSecret(config.loop?.toolInputSecret, 'loop.toolInputSecret');
  const policyNames = new Set<string>(['max-steps']);
  for (const policy of config.loop?.stopPolicies ?? []) {
    if (!policy.name || policyNames.has(policy.name)) {
      throw new TypeError('Agent stop policy names must be non-empty and unique');
    }
    policyNames.add(policy.name);
  }
  return {
    checkpointEveryEvents,
    maxSteps,
    ...(idleTimeoutMs !== undefined && { idleTimeoutMs }),
    ...(maxDurationMs !== undefined && { maxDurationMs }),
    stepSpendTimeoutMs,
  };
}

export function createAgentRuntimeState<CONTEXT, TOOLS extends AgentToolSet>(
  config: AgentRuntimeConfig<CONTEXT, TOOLS>,
): AgentRuntimeState<CONTEXT, TOOLS> {
  const coordinator = createAgentSessionCoordinator();
  const generateId = config.generateId ?? (() => crypto.randomUUID());
  const now = config.now ?? (() => new Date());
  const runtimeEpoch = generateId();
  const admissionLanes = createRuntimeAdmissionLanes();
  const quietWindows = createQuietWindowRegistry();
  /**
   * Whether this runtime can ever inject, decided once from the configuration.
   *
   * A function policy might return `'inject'` for any input, so its mere
   * presence enables the machinery. When it cannot, the executor keeps exactly
   * the path it had before — no `prepareStep` it did not ask for, and no work
   * at any boundary.
   */
  const injectionPossible =
    typeof config.runs?.inputPolicy === 'function' ||
    config.runs?.inputPolicy === 'inject';
  const injection = injectionPossible ? createAgentInjectionRegistry() : undefined;
  const {
    checkpointEveryEvents,
    maxSteps,
    idleTimeoutMs,
    maxDurationMs,
    stepSpendTimeoutMs,
  } = resolveLoopLimits(config);

  const publish = async (event: AgentRuntimeEvent): Promise<void> => {
    try {
      await config.publish?.(event);
    } catch (error) {
      // Product delivery cannot roll back an already committed runtime transition.
      try {
        await config.onPublishError?.({ event, error });
      } catch {
        // Delivery diagnostics are isolated from the canonical run as well.
      }
    }
  };

  const executeRun = createRunExecutor<CONTEXT, TOOLS>({
    config,
    publish,
    runtimeEpoch,
    generateId,
    now,
    checkpointEveryEvents,
    maxSteps,
    ...(idleTimeoutMs !== undefined && { idleTimeoutMs }),
    ...(maxDurationMs !== undefined && { maxDurationMs }),
    stepSpendTimeoutMs,
    ...(injection && { injection }),
  });

  return {
    config,
    coordinator,
    tickets: new Map(),
    generateId,
    now,
    admissionLanes,
    quietWindows,
    gate: createRuntimeAdmissionGate(),
    ...(injection && { injection }),
    publish,
    executeRun,
  };
}
