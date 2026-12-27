import { z } from 'zod';
import { nonEmptyString } from '../session-primitives';
import type { ExecutorDelta, ExecutorModelUsage } from '../vocabulary';
import {
  type ClaudeAssistantErrorFallback,
  parseHttpStatus,
  resolveClaudeFailureKind,
  resolveClaudeFailureMessage,
} from './failure';
import type { ClaudeRecord } from './protocol';

const MAX_MODEL_USAGE_ENTRIES = 64;
const MAX_MODEL_KEY_CHARS = 256;
const MAX_PROVIDER_CHARS = 128;

const ClaudeWireModelUsageSchema = z.looseObject({
  inputTokens: z.int().nonnegative(),
  outputTokens: z.int().nonnegative(),
  cacheReadInputTokens: z.int().nonnegative().nullish(),
  cacheCreationInputTokens: z.int().nonnegative().nullish(),
  thinkingTokens: z.int().nonnegative().nullish(),
  cacheCreationEphemeral5mInputTokens: z.int().nonnegative().nullish(),
  cacheCreationEphemeral1hInputTokens: z.int().nonnegative().nullish(),
  webSearchRequests: z.int().nonnegative().nullish(),
  costUSD: z.number().nonnegative().nullish(),
  contextWindow: z.int().nonnegative().nullish(),
  maxOutputTokens: z.int().nonnegative().nullish(),
  canonicalModel: z.string().nullish(),
  provider: z.string().nullish(),
  costBasis: z.string().nullish(),
});

/** Token and ledger counters accumulated across intermediate `result` records of a steered turn. */
export interface ClaudeAccumulatedUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  cacheCreationInputTokens?: number;
  thinkingTokens?: number;
  costUsd?: number;
  modelUsage?: Record<string, ExecutorModelUsage>;
}

/** Mutable result-tracking slice of one Claude turn's state. */
export interface ClaudeResultTurnState {
  readonly turnId: string;
  interruptRequested: boolean;
  assistantError?: ClaudeAssistantErrorFallback;
  readonly pendingSteers: Set<string>;
  readonly lifecyclePendingSteers: Set<string>;
  accumulatedUsage?: ClaudeAccumulatedUsage;
}

/** Verdict emitted by {@link classifyClaudeResult}: final turn end or intermediate steered step. */
export type ClaudeResultVerdict =
  | {
      kind: 'end';
      deltas: ExecutorDelta[];
      outcome: 'completed' | 'interrupted' | 'failed';
    }
  | { kind: 'continue' };

function rawResult(subtype: string) {
  return { source: 'claude', type: `result/${subtype}` };
}

function outcomeOf(
  record: Extract<ClaudeRecord, { type: 'result' }>,
  state: Pick<ClaudeResultTurnState, 'interruptRequested'>,
): 'completed' | 'interrupted' | 'failed' {
  if (state.interruptRequested) return 'interrupted';
  return record.is_error ? 'failed' : 'completed';
}

function normalizeCostBasis(
  value: string | null | undefined,
): ExecutorModelUsage['costBasis'] {
  return value === 'list' || value === 'managed' || value === 'unknown'
    ? value
    : undefined;
}

function extractClaudeModelUsage(
  rawMap: Readonly<Record<string, unknown>> | null | undefined,
): Record<string, ExecutorModelUsage> | undefined {
  if (rawMap === null || rawMap === undefined) return undefined;
  const entries = new Map<string, ExecutorModelUsage>();
  for (const key of Object.keys(rawMap).sort((a, b) => a.localeCompare(b))) {
    if (entries.size >= MAX_MODEL_USAGE_ENTRIES) break;
    const trimmedKey = nonEmptyString(key)?.trim();
    if (trimmedKey === undefined) continue;
    const normalizedKey = trimmedKey.slice(0, MAX_MODEL_KEY_CHARS);
    if (normalizedKey === '__proto__' || entries.has(normalizedKey)) continue;
    const parsed = ClaudeWireModelUsageSchema.safeParse(rawMap[key]);
    if (!parsed.success) continue;
    const row = parsed.data;
    const canonicalModel = nonEmptyString(row.canonicalModel)
      ?.trim()
      .slice(0, MAX_MODEL_KEY_CHARS);
    const provider = nonEmptyString(row.provider)?.trim().slice(0, MAX_PROVIDER_CHARS);
    const costBasis = normalizeCostBasis(row.costBasis);
    entries.set(normalizedKey, {
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      ...(row.cacheReadInputTokens != null && {
        cacheReadInputTokens: row.cacheReadInputTokens,
      }),
      ...(row.cacheCreationInputTokens != null && {
        cacheCreationInputTokens: row.cacheCreationInputTokens,
      }),
      ...(row.thinkingTokens != null && { thinkingTokens: row.thinkingTokens }),
      ...(row.cacheCreationEphemeral5mInputTokens != null && {
        cacheCreationEphemeral5mInputTokens: row.cacheCreationEphemeral5mInputTokens,
      }),
      ...(row.cacheCreationEphemeral1hInputTokens != null && {
        cacheCreationEphemeral1hInputTokens: row.cacheCreationEphemeral1hInputTokens,
      }),
      ...(row.webSearchRequests != null && { webSearchRequests: row.webSearchRequests }),
      ...(row.costUSD != null &&
        Number.isFinite(row.costUSD) && { costUsd: row.costUSD }),
      ...(row.contextWindow != null && { contextWindow: row.contextWindow }),
      ...(row.maxOutputTokens != null && { maxOutputTokens: row.maxOutputTokens }),
      ...(canonicalModel !== undefined && { canonicalModel }),
      ...(provider !== undefined && { provider }),
      ...(costBasis !== undefined && { costBasis }),
    });
  }
  return entries.size > 0 ? Object.fromEntries(entries) : undefined;
}

function addOptionalCount(
  left: number | undefined,
  right: number | null | undefined,
): number | undefined {
  if (left === undefined && right == null) return undefined;
  return (left ?? 0) + (right ?? 0);
}

function accumulateResultUsage(
  previous: ClaudeAccumulatedUsage | undefined,
  record: Extract<ClaudeRecord, { type: 'result' }>,
): ClaudeAccumulatedUsage {
  const usage = record.usage;
  const thinkingTokens = usage?.output_tokens_details?.thinking_tokens;
  const modelUsage = extractClaudeModelUsage(record.modelUsage);
  const inputTokens = addOptionalCount(previous?.inputTokens, usage?.input_tokens);
  const outputTokens = addOptionalCount(previous?.outputTokens, usage?.output_tokens);
  const cachedInputTokens = addOptionalCount(
    previous?.cachedInputTokens,
    usage?.cache_read_input_tokens,
  );
  const cacheCreationInputTokens = addOptionalCount(
    previous?.cacheCreationInputTokens,
    usage?.cache_creation_input_tokens,
  );
  const totalThinking = addOptionalCount(previous?.thinkingTokens, thinkingTokens);
  const costUsd = record.total_cost_usd ?? previous?.costUsd;
  const latestModelUsage = modelUsage ?? previous?.modelUsage;
  return {
    ...(inputTokens !== undefined && { inputTokens }),
    ...(outputTokens !== undefined && { outputTokens }),
    ...(cachedInputTokens !== undefined && { cachedInputTokens }),
    ...(cacheCreationInputTokens !== undefined && { cacheCreationInputTokens }),
    ...(totalThinking !== undefined && { thinkingTokens: totalThinking }),
    ...(costUsd !== undefined && { costUsd }),
    ...(latestModelUsage !== undefined && { modelUsage: latestModelUsage }),
  };
}

/** Extract non-empty echoed client prompt UUIDs from a Claude record that carries them. */
export function satisfiedUserMessageUuids(record: {
  readonly user_message_uuid?: string | null | undefined;
  readonly user_message_uuids?: unknown;
}): readonly string[] | undefined {
  if (Array.isArray(record.user_message_uuids)) {
    const ids = record.user_message_uuids.filter(
      (entry): entry is string => typeof entry === 'string' && entry.length > 0,
    );
    if (ids.length > 0) return ids;
  }
  if (
    typeof record.user_message_uuid === 'string' &&
    record.user_message_uuid.length > 0
  ) {
    return [record.user_message_uuid];
  }
  return undefined;
}

/**
 * Classify a Claude `result` record. When mid-turn steers are still pending on this turn and the
 * `result` only settled an earlier prompt phase (proven by `user_message_uuids`, open
 * `command_lifecycle` steer entries, a non-human autonomous origin, or an unrequested preemption
 * abort), accumulate its usage and return `continue` so the active turn stream stays open for
 * the steered continuation.
 */
export function classifyClaudeResult(
  record: Extract<ClaudeRecord, { type: 'result' }>,
  state: ClaudeResultTurnState,
): ClaudeResultVerdict {
  const combined = accumulateResultUsage(state.accumulatedUsage, record);
  const satisfied = satisfiedUserMessageUuids(record);

  if (state.pendingSteers.size > 0) {
    if (satisfied !== undefined) {
      for (const id of satisfied) {
        state.pendingSteers.delete(id);
        state.lifecyclePendingSteers.delete(id);
      }
      if (state.pendingSteers.size > 0) {
        state.accumulatedUsage = combined;
        state.assistantError = undefined;
        return { kind: 'continue' };
      }
    } else if (state.lifecyclePendingSteers.size > 0) {
      state.accumulatedUsage = combined;
      state.assistantError = undefined;
      return { kind: 'continue' };
    } else if (record.origin?.kind !== undefined && record.origin.kind !== 'human') {
      state.accumulatedUsage = combined;
      state.assistantError = undefined;
      return { kind: 'continue' };
    } else if (
      !state.interruptRequested &&
      (record.terminal_reason === 'aborted_streaming' ||
        record.terminal_reason === 'aborted_tools')
    ) {
      state.accumulatedUsage = combined;
      state.assistantError = undefined;
      return { kind: 'continue' };
    } else {
      // Legacy CLI or scripted query without UUID/lifecycle attribution folded into one result.
      state.pendingSteers.clear();
      state.lifecyclePendingSteers.clear();
    }
  }

  state.accumulatedUsage = undefined;
  const outcome = outcomeOf(record, state);
  const deltas: ExecutorDelta[] = [
    {
      type: 'usage',
      turnId: state.turnId,
      itemId: 'usage',
      raw: rawResult(record.subtype),
      ...(combined.inputTokens !== undefined && { inputTokens: combined.inputTokens }),
      ...(combined.outputTokens !== undefined && { outputTokens: combined.outputTokens }),
      ...(combined.cachedInputTokens !== undefined && {
        cachedInputTokens: combined.cachedInputTokens,
      }),
      ...(combined.cacheCreationInputTokens !== undefined && {
        cacheCreationInputTokens: combined.cacheCreationInputTokens,
      }),
      ...(combined.thinkingTokens !== undefined && {
        thinkingTokens: combined.thinkingTokens,
      }),
      ...(combined.costUsd !== undefined && { costUsd: combined.costUsd }),
      ...(combined.modelUsage !== undefined && { modelUsage: combined.modelUsage }),
    },
  ];
  if (outcome === 'failed') {
    const resultStatus =
      parseHttpStatus(record.api_error_status) ?? parseHttpStatus(record.apiErrorStatus);
    deltas.push({
      type: 'error',
      turnId: state.turnId,
      itemId: 'failure',
      raw: rawResult(record.subtype),
      kind: resolveClaudeFailureKind(resultStatus, state.assistantError),
      message: resolveClaudeFailureMessage(record, state.assistantError),
    });
  }
  deltas.push({
    type: 'turn-end',
    turnId: state.turnId,
    itemId: 'end',
    raw: rawResult(record.subtype),
    outcome,
  });
  return { kind: 'end', deltas, outcome };
}
