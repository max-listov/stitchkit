import type { ZodType, z } from 'zod';
import {
  assertNonNegativeSafeInteger,
  assertPositiveSafeInteger,
} from '../../internal/positive-integer';
import type { AgentToolSet } from '../../tools/agent-tools';
import { AgentContextOverflowError } from '../context-refusal';
import type { AgentModelDescriptor } from '../providers/models';
import { addUsage } from '../runtime-internals';
import type { AgentMessage, AgentSnapshot, AgentUsage } from '../schemas';
import type { AgentRuntimeStore } from '../stores/store';
import type { AgentHistoryEvidencePolicy } from '../terminal-status';
import {
  type AgentCompactionContext,
  type AgentCompactionResult,
  selectCompactableHistory,
  structuredCompaction,
} from './compaction';
import {
  AgentCompactionIncompleteError,
  type BoundCompactionToolResultsOptions,
  boundCompactionToolResults,
  unpackPolicySummaryOutput,
} from './compaction-bounds';

export {
  AgentCompactionIncompleteError,
  type BoundCompactionToolResultsOptions,
  boundCompactionToolResults,
};

const DEFAULT_KEEP_RECENT_TURNS: readonly number[] = [2, 1, 0];
const DEFAULT_MANUAL_KEEP_RECENT_TURNS: readonly number[] = [1, 0];
const DEFAULT_MIN_NON_SUMMARY_MESSAGES = 2;
const DEFAULT_MAX_ATTEMPTS = 2;

/** Compaction trigger mode shared across threshold, manual, and idle runs. */
export type AgentCompactionMode = 'threshold' | 'manual' | 'idle';

export interface AgentCompactionPolicyContext {
  readonly snapshot: AgentSnapshot;
  readonly mode: AgentCompactionMode;
  readonly model?: AgentModelDescriptor;
  readonly tools?: AgentToolSet;
  readonly context?: unknown;
}

export interface AgentCompactionPolicySummarizeContext<SUMMARY>
  extends AgentCompactionContext<SUMMARY> {
  readonly mode: AgentCompactionMode;
  readonly keepRecentTurns: number;
  readonly attempt: number;
  readonly cascadeStep: number;
  /** `eligibleMessages` with oversized `tool-result` outputs bounded (unless `toolResultBounds: false`). */
  readonly boundedMessages: readonly AgentMessage[];
}

export type AgentCompactionPolicySummaryOutput<SUMMARY> =
  | SUMMARY
  | {
      readonly summary: SUMMARY;
      readonly usage?: AgentUsage;
      /** Any value other than `'stop'` rejects the summary before writing and leaves history untouched. */
      readonly finishReason?: string;
      readonly responseId?: string;
      readonly modelId?: string;
    };

export interface AgentCompactionUsageEvent {
  readonly conversationId: string;
  readonly mode: AgentCompactionMode;
  readonly keepRecentTurns: number;
  readonly attempt: number;
  readonly cascadeStep: number;
  readonly usage: AgentUsage;
  readonly completed: boolean;
  readonly finishReason?: string;
  readonly responseId?: string;
  readonly modelId?: string;
  readonly model?: AgentModelDescriptor;
  readonly tools?: AgentToolSet;
  readonly context?: unknown;
}

export interface AgentCompactionPolicyInput<SUMMARY = unknown> {
  conversationId: string;
  store: AgentRuntimeStore;
  signal: AbortSignal;
  /** Compaction trigger mode. Default `'threshold'`. */
  mode?: AgentCompactionMode;
  previousSummary?: SUMMARY;
  model?: AgentModelDescriptor;
  tools?: AgentToolSet;
  context?: unknown;
}

export interface AgentCompactionPolicyResult extends AgentCompactionResult {
  readonly mode: AgentCompactionMode;
  readonly appliedKeepRecentTurns?: number;
  readonly calls: readonly AgentCompactionUsageEvent[];
}

export interface CompactionPolicyConfig<SUMMARY_SCHEMA extends ZodType> {
  schema: SUMMARY_SCHEMA;
  /** Application-supplied size estimator (tokens, characters, etc.) over a message slice. */
  measure(
    messages: readonly AgentMessage[],
    context: AgentCompactionPolicyContext,
  ): number | Promise<number>;
  /** Size threshold above which `threshold` mode compacts (`measure(snapshot.messages) > threshold`). */
  threshold(
    snapshot: AgentSnapshot,
    context: AgentCompactionPolicyContext,
  ): number | Promise<number>;
  /**
   * Hard limit checked in `threshold` mode when compaction is disabled (`enabled: false`).
   * Defaults to `threshold` when omitted; exceeding it throws `AgentContextOverflowError`.
   */
  overflowThreshold?(
    snapshot: AgentSnapshot,
    context: AgentCompactionPolicyContext,
  ): number | Promise<number>;
  /** Message used when throwing `AgentContextOverflowError` for a disabled compaction policy. */
  overflowMessage?: string;
  /** Whether compaction is enabled for this conversation. Default `true`. */
  enabled?:
    | boolean
    | ((
        snapshot: AgentSnapshot,
        context: AgentCompactionPolicyContext,
      ) => boolean | Promise<boolean>);
  /** Whole-turn keep cascade for `threshold` mode. Default `[2, 1, 0]`. */
  keepRecentTurns?: readonly number[];
  /** Whole-turn keep cascade for `manual` and `idle` modes. Default `[1, 0]`. */
  manualKeepRecentTurns?: readonly number[];
  /** Minimum non-summary messages required before `manual` or `idle` compaction runs. Default `2`. */
  minNonSummaryMessages?: number;
  /** Minimum measured size of `eligibleMessages` required for `idle` mode to call `summarize`. */
  minGain?:
    | number
    | ((
        snapshot: AgentSnapshot,
        context: AgentCompactionPolicyContext,
      ) => number | Promise<number>);
  /** Bounds oversized `tool-result` outputs in `boundedMessages`. Pass `false` to disable. */
  toolResultBounds?: BoundCompactionToolResultsOptions | false;
  evidencePolicy?: AgentHistoryEvidencePolicy;
  /** CAS retry attempts per cascade step. Default `2`. */
  maxAttempts?: number;
  summarize(
    context: AgentCompactionPolicySummarizeContext<z.infer<SUMMARY_SCHEMA>>,
  ):
    | AgentCompactionPolicySummaryOutput<z.infer<SUMMARY_SCHEMA>>
    | Promise<AgentCompactionPolicySummaryOutput<z.infer<SUMMARY_SCHEMA>>>;
  createSummaryMessage(input: {
    conversationId: string;
    summary: z.infer<SUMMARY_SCHEMA>;
    compactedMessages: readonly AgentMessage[];
  }): AgentMessage;
  readPreviousSummary?(message: AgentMessage): z.infer<SUMMARY_SCHEMA>;
  /** Called for every summarization model call that reports usage, including retries and incomplete calls. */
  onUsage?(event: AgentCompactionUsageEvent): void | Promise<void>;
}

function validateCascade(name: string, values: readonly number[]): readonly number[] {
  if (values.length === 0) {
    throw new RangeError(`${name} must contain at least one non-negative integer`);
  }
  for (const value of values) {
    assertNonNegativeSafeInteger(name, value);
  }
  return [...values];
}

async function resolveNonNegativeNumber(
  name: string,
  value: number | Promise<number>,
): Promise<number> {
  const resolved = await value;
  if (typeof resolved !== 'number' || !Number.isFinite(resolved) || resolved < 0) {
    throw new RangeError(`${name} must resolve to a non-negative finite number`);
  }
  return resolved;
}

function hasActiveRun(snapshot: AgentSnapshot): boolean {
  return snapshot.runs.some(
    (run) =>
      run.state === 'queued' ||
      run.state === 'running' ||
      run.state === 'interrupt_requested',
  );
}

function makePolicyContext(
  snapshot: AgentSnapshot,
  mode: AgentCompactionMode,
  input: Pick<AgentCompactionPolicyInput, 'model' | 'tools' | 'context'>,
): AgentCompactionPolicyContext {
  return {
    snapshot,
    mode,
    ...(input.model !== undefined && { model: input.model }),
    ...(input.tools !== undefined && { tools: input.tools }),
    ...(input.context !== undefined && { context: input.context }),
  };
}

async function shouldCompactIdleStep<SUMMARY_SCHEMA extends ZodType>(
  config: CompactionPolicyConfig<SUMMARY_SCHEMA>,
  snapshot: AgentSnapshot,
  keepRecentTurns: number,
  stepCtx: AgentCompactionPolicyContext,
): Promise<boolean> {
  if (hasActiveRun(snapshot)) return false;
  if (config.minGain === undefined) return true;
  const { compactable } = selectCompactableHistory({
    messages: snapshot.messages,
    keepRecentTurns,
    ...(config.evidencePolicy !== undefined && {
      evidencePolicy: config.evidencePolicy,
    }),
  });
  if (compactable.length === 0) return true;
  const gain = await resolveNonNegativeNumber(
    'measure',
    config.measure(compactable, stepCtx),
  );
  const required = await resolveNonNegativeNumber(
    'minGain',
    typeof config.minGain === 'function'
      ? config.minGain(snapshot, stepCtx)
      : config.minGain,
  );
  return gain >= required;
}

interface CascadeStepState {
  readonly mode: AgentCompactionMode;
  readonly keepRecentTurns: number;
  readonly cascadeStep: number;
  readonly maxAttempts: number;
  readonly input: AgentCompactionPolicyInput;
  readonly isOverThreshold: (
    snapshot: AgentSnapshot,
    policyContext: AgentCompactionPolicyContext,
  ) => Promise<boolean>;
  readonly recordUsage: (event: AgentCompactionUsageEvent) => Promise<void>;
}

function buildCascadeStepCompactor<SUMMARY_SCHEMA extends ZodType>(
  config: CompactionPolicyConfig<SUMMARY_SCHEMA>,
  step: CascadeStepState,
) {
  let stepAttempt = 0;
  return structuredCompaction({
    schema: config.schema,
    keepRecentTurns: step.keepRecentTurns,
    maxAttempts: step.maxAttempts,
    ...(config.evidencePolicy !== undefined && {
      evidencePolicy: config.evidencePolicy,
    }),
    ...(config.readPreviousSummary !== undefined && {
      readPreviousSummary: config.readPreviousSummary,
    }),
    threshold: async (snapshot) => {
      const stepCtx = makePolicyContext(snapshot, step.mode, step.input);
      if (step.mode === 'threshold') return step.isOverThreshold(snapshot, stepCtx);
      if (step.mode === 'idle') {
        return shouldCompactIdleStep(config, snapshot, step.keepRecentTurns, stepCtx);
      }
      return true;
    },
    summarize: async (ctx) => {
      stepAttempt += 1;
      const boundedMessages =
        config.toolResultBounds === false
          ? ctx.eligibleMessages
          : boundCompactionToolResults(ctx.eligibleMessages, config.toolResultBounds);
      const raw = await config.summarize({
        ...ctx,
        mode: step.mode,
        keepRecentTurns: step.keepRecentTurns,
        attempt: stepAttempt,
        cascadeStep: step.cascadeStep,
        boundedMessages,
      });
      const unpacked = unpackPolicySummaryOutput(config.schema, raw);
      if (unpacked.usage !== undefined) {
        await step.recordUsage({
          conversationId: ctx.conversationId,
          mode: step.mode,
          keepRecentTurns: step.keepRecentTurns,
          attempt: stepAttempt,
          cascadeStep: step.cascadeStep,
          usage: unpacked.usage,
          completed: unpacked.completed,
          ...(unpacked.finishReason !== undefined && {
            finishReason: unpacked.finishReason,
          }),
          ...(unpacked.responseId !== undefined && {
            responseId: unpacked.responseId,
          }),
          ...(unpacked.modelId !== undefined && { modelId: unpacked.modelId }),
          ...(ctx.model !== undefined && { model: ctx.model }),
          ...(ctx.tools !== undefined && { tools: ctx.tools }),
          ...(ctx.context !== undefined && { context: ctx.context }),
        });
      }
      if (!unpacked.completed) {
        throw new AgentCompactionIncompleteError(unpacked.finishReason, unpacked.usage);
      }
      return {
        summary: unpacked.summary,
        ...(unpacked.usage !== undefined && { usage: unpacked.usage }),
      };
    },
    createSummaryMessage: config.createSummaryMessage,
  });
}

/**
 * One compaction policy road for threshold, manual, and idle runs.
 *
 * Wraps `structuredCompaction` with a configurable `keepRecentTurns` cascade
 * (`[2, 1, 0]` for threshold, `[1, 0]` for manual and idle), application-supplied
 * size estimation and thresholds, disabled-compaction overflow refusal,
 * disclosed `tool-result` bounding, incomplete-summary rejection, and per-call
 * usage reporting.
 */
export function createCompactionPolicy<SUMMARY_SCHEMA extends ZodType>(
  config: CompactionPolicyConfig<SUMMARY_SCHEMA>,
) {
  const thresholdCascade = validateCascade(
    'keepRecentTurns',
    config.keepRecentTurns ?? DEFAULT_KEEP_RECENT_TURNS,
  );
  const manualCascade = validateCascade(
    'manualKeepRecentTurns',
    config.manualKeepRecentTurns ?? DEFAULT_MANUAL_KEEP_RECENT_TURNS,
  );
  const minNonSummaryMessages =
    config.minNonSummaryMessages ?? DEFAULT_MIN_NON_SUMMARY_MESSAGES;
  assertNonNegativeSafeInteger('minNonSummaryMessages', minNonSummaryMessages);
  const maxAttempts = config.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  assertPositiveSafeInteger('maxAttempts', maxAttempts);
  if (config.toolResultBounds !== false && config.toolResultBounds !== undefined) {
    boundCompactionToolResults([], config.toolResultBounds);
  }

  const isOverThreshold = async (
    snapshot: AgentSnapshot,
    policyContext: AgentCompactionPolicyContext,
  ): Promise<boolean> => {
    const size = await resolveNonNegativeNumber(
      'measure',
      config.measure(snapshot.messages, policyContext),
    );
    const limit = await resolveNonNegativeNumber(
      'threshold',
      config.threshold(snapshot, policyContext),
    );
    return size > limit;
  };

  return async (
    input: AgentCompactionPolicyInput<z.infer<SUMMARY_SCHEMA>>,
  ): Promise<AgentCompactionPolicyResult> => {
    const mode: AgentCompactionMode = input.mode ?? 'threshold';
    const initial = await input.store.loadSnapshot(input.conversationId);
    const initialCtx = makePolicyContext(initial, mode, input);
    const enabled =
      config.enabled === undefined
        ? true
        : typeof config.enabled === 'function'
          ? await config.enabled(initial, initialCtx)
          : config.enabled;

    if (!enabled) {
      if (mode === 'manual') {
        throw new AgentContextOverflowError(
          config.overflowMessage ?? 'Compaction is disabled for this conversation',
        );
      }
      if (mode === 'threshold') {
        const size = await resolveNonNegativeNumber(
          'measure',
          config.measure(initial.messages, initialCtx),
        );
        const overflowLimit = await resolveNonNegativeNumber(
          'overflowThreshold',
          config.overflowThreshold
            ? config.overflowThreshold(initial, initialCtx)
            : config.threshold(initial, initialCtx),
        );
        if (size > overflowLimit) {
          throw new AgentContextOverflowError(
            config.overflowMessage ??
              'Compaction is disabled and conversation history exceeds the configured budget',
          );
        }
      }
      return { outcome: 'not_needed', mode, snapshot: initial, attempts: 1, calls: [] };
    }

    if (mode === 'idle' && hasActiveRun(initial)) {
      return { outcome: 'not_needed', mode, snapshot: initial, attempts: 1, calls: [] };
    }
    if (mode === 'manual' || mode === 'idle') {
      const nonSummaryCount = initial.messages.filter(
        (message) => message.role !== 'summary',
      ).length;
      if (nonSummaryCount < minNonSummaryMessages) {
        return {
          outcome: 'nothing_eligible',
          mode,
          snapshot: initial,
          attempts: 1,
          calls: [],
        };
      }
    }

    const cascade = mode === 'threshold' ? thresholdCascade : manualCascade;
    const calls: AgentCompactionUsageEvent[] = [];
    let accumulatedUsage: AgentUsage | undefined;
    let totalAttempts = 0;
    let appliedKeepRecentTurns: number | undefined;
    let lastOutcome: AgentCompactionResult['outcome'] = 'not_needed';
    let lastSnapshot = initial;

    const recordUsage = async (event: AgentCompactionUsageEvent): Promise<void> => {
      calls.push(event);
      accumulatedUsage = addUsage(accumulatedUsage, event.usage);
      await config.onUsage?.(event);
    };

    for (let index = 0; index < cascade.length; index += 1) {
      const keep = cascade[index] ?? 0;
      const stepCompactor = buildCascadeStepCompactor(config, {
        mode,
        keepRecentTurns: keep,
        cascadeStep: index + 1,
        maxAttempts,
        input,
        isOverThreshold,
        recordUsage,
      });
      const stepResult = await stepCompactor({
        conversationId: input.conversationId,
        store: input.store,
        signal: input.signal,
        ...(index === 0 && input.previousSummary !== undefined
          ? { previousSummary: input.previousSummary }
          : {}),
        ...(input.model !== undefined && { model: input.model }),
        ...(input.tools !== undefined && { tools: input.tools }),
        ...(input.context !== undefined && { context: input.context }),
      });

      totalAttempts += stepResult.attempts;
      lastSnapshot = stepResult.snapshot;
      lastOutcome = stepResult.outcome;
      if (stepResult.outcome === 'applied') appliedKeepRecentTurns = keep;
      if (stepResult.outcome === 'conflict' || stepResult.outcome === 'not_found') break;
      if (mode === 'threshold') {
        if (stepResult.outcome === 'not_needed') break;
        const afterCtx = makePolicyContext(stepResult.snapshot, mode, input);
        if (!(await isOverThreshold(stepResult.snapshot, afterCtx))) break;
      } else if (stepResult.outcome === 'applied') {
        break;
      }
    }

    const finalOutcome =
      appliedKeepRecentTurns !== undefined &&
      (lastOutcome === 'nothing_eligible' || lastOutcome === 'not_needed')
        ? 'applied'
        : lastOutcome;

    return {
      outcome: finalOutcome,
      mode,
      snapshot: lastSnapshot,
      attempts: totalAttempts,
      calls,
      ...(appliedKeepRecentTurns !== undefined && { appliedKeepRecentTurns }),
      ...(accumulatedUsage !== undefined && { usage: accumulatedUsage }),
    };
  };
}
