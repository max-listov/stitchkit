import type { z } from 'zod';
import type { AgentProviderEnvelope } from '../../agent-parts/parts';
import type { MutationQueue } from '../../internal/mutation-queue';
import type { AgentToolSet } from '../../tools/agent-tools';
import { type AgentRuntimeEvent, agentDurableEventId } from '../events';
import type { ModelInvocationTrace } from '../invocation-schema';
import type { AgentResolvedModel } from '../providers/models';
import {
  addUsage,
  type createIdleDeadline,
  findRun,
  statedUsage,
} from '../runtime-internals';
import {
  type AgentMessage,
  type AgentMessagePart,
  AgentMessagePartSchema,
  AgentMessageSchema,
  type AgentRun,
  type AgentSnapshot,
  type AgentTerminalReason,
  type AgentUsage,
  type AgentUsageValue,
} from '../schemas';
import { AgentRuntimeConflictError, appliedSnapshot } from '../terminal-commit';
import type { AgentInjectionRegistry } from './injection';
import type { AgentInvocationScope } from './invocations';
import type { createAgentRunOperationLifecycle } from './run-operation-lifecycle';
import type { AgentRuntimeConfig, AgentRuntimeRunContext } from './runtime';

/** Everything one run needs from the factory that owns it. */
export interface RunExecutorDependencies<CONTEXT, TOOLS extends AgentToolSet> {
  config: AgentRuntimeConfig<CONTEXT, TOOLS>;
  publish(event: AgentRuntimeEvent): Promise<void>;
  runtimeEpoch: string;
  generateId(): string;
  now(): Date;
  checkpointEveryEvents: number;
  maxSteps: number;
  idleTimeoutMs?: number;
  maxDurationMs?: number;
  stepSpendTimeoutMs: number;
  /**
   * Present only when this runtime's `inputPolicy` can ever produce `inject`.
   *
   * `undefined` keeps the executor on exactly the path it had before: no
   * `prepareStep` is installed unless the application asked for one, and no
   * boundary does any work.
   */
  injection?: AgentInjectionRegistry;
}

/** What the runtime hands `executeRun` for one accepted run. */
export interface RunExecutionInput<CONTEXT> {
  acceptedRun: AgentRun;
  context: CONTEXT;
  signal: AbortSignal;
  /** The admission lane this run belongs to — the key injection is offered on. */
  key: string;
  /** Recovery uses this to distinguish queue handoff from durable acquisition. */
  onAcquired?(): void;
}

/**
 * What every phase of one run reads and writes.
 *
 * These were locals of one closure; they are one object now so each phase
 * names what it touches by taking it, rather than by being written inside the
 * scope that declares it. Mutable on purpose: a phase that learns a newer run
 * revision leaves it here for the next phase, exactly as the closure did.
 */
export interface RunExecutionState {
  run: AgentRun;
  /**
   * The history the prompt was built from. Reassigned only from a read that
   * carries the conversation's messages.
   */
  snapshot: AgentSnapshot;
  /**
   * The conversation version this executor last observed.
   *
   * It tracks `snapshot` while there is one to track, and outlives it: after
   * the stream, both the durable-interrupt path and the terminal resolution
   * learn a newer version from a one-run read that carries no messages at
   * all. `snapshot` stays what it has always been — the history the prompt
   * was built from — and is not reassigned from a read that has no history in
   * it.
   */
  observedVersion: number;
  assistant: AgentMessage;
  readonly parts: AgentMessagePart[];
  /**
   * Inputs this run took on at a step boundary, and has not yet committed.
   *
   * Local until the terminal commit. A run that ends any other way — a crash,
   * a close, an interrupt — leaves every one of these an ordinary queued run,
   * which is what makes the ordering safe (→ ADR 0113).
   */
  readonly absorbed: Map<string, string[]>;
  eventsSinceCheckpoint: number;
  sequence: number;
  /**
   * Characters of transient text and reasoning published for this run so far. A repeated call
   * withdraws what it streamed by telling subscribers how much of each to keep.
   */
  transientChars: { text: number; reasoning: number };
  /**
   * Tool calls whose terminal `tool-status` is out. A progress report from one
   * of them is late — a promise the handler left running — and is dropped, so
   * it cannot reappear on a screen that already shows the call settled.
   */
  readonly settledToolCalls: Set<string>;
  terminalReason: AgentTerminalReason;
  // A requeued run re-executes from scratch and pays the provider again, so
  // its figure continues the one the earlier attempt persisted rather than
  // replacing it. Without the durable field there was nothing to continue
  // from: the crashed attempt's tokens lived only in an event its executor
  // never survived to emit.
  nonModelUsage: AgentUsage | undefined;
  modelUsage: AgentUsage | undefined;
  /**
   * What retried attempts cost. Kept apart from `modelUsage` because the
   * native loop's `finish` part carries the total for the attempt that finished
   * and `mergeModelTotals` takes that total as authoritative — folding an
   * abandoned attempt into the same figure lost it on the next `finish`.
   */
  abandonedUsage: AgentUsage | undefined;
  usage: AgentUsage | undefined;
  // Whether the provider ever told us the run was over. It is the difference
  // between a total and a floor, and it is the only thing `partial` can
  // honestly mean on a terminal event — it used to be a constant per event
  // kind, `true` on every checkpoint and `false` on every terminal including
  // the ones that were abandoned mid-stream.
  sawProviderFinish: boolean;
  step: number;
  /** The current step under `stepBarriers`: held text, a failed call, reasoning so far. */
  stepGuard: {
    text: string;
    toolFailed: boolean;
    reasoningChars: number;
  };
  selectedModel: AgentResolvedModel | undefined;
  internalCause: unknown;
  providerStreamCleanupFailure: unknown;
  reasoningPartIndex: number | undefined;
  /** Distinct reasoning blocks indexed by provider stream part ID for multi-block preservation. */
  readonly reasoningPartIndexes: Map<string, number>;
  /** Active unnamed text block index within the current step. */
  textPartIndex?: number;
  /** Distinct text blocks indexed by provider stream part ID for provider-envelope preservation. */
  readonly textPartIndexes: Map<string, number>;
  /** Set when `protocol.acceptTerminal` already settled acceptance inside the step loop. */
  terminalDecision: 'accepted' | 'rejected' | undefined;
  /** Set when continuation execution paused awaiting further approval or user input. */
  pausedForInteraction?: boolean;
  firstOutputAt: number | undefined;
  terminalPolicyName: string | undefined;
  // The prompt size of the last completed step — the one number that says
  // how full the window is. Cumulative `usage.inputTokens` counts every
  // step's prompt again and is several times this; substituting it would
  // report a model as overflowing while it had room.
  lastPromptTokens: AgentUsageValue;
}

type RootTrace<CONTEXT, TOOLS extends AgentToolSet> = ReturnType<
  NonNullable<AgentRuntimeConfig<CONTEXT, TOOLS>['observe']>['rootTrace']
>;

/** One acquired run: its dependencies, its input, its state and its owned machinery. */
export interface RunExecution<CONTEXT, TOOLS extends AgentToolSet> {
  invocation?: AgentInvocationScope;
  invocationTrace?: ModelInvocationTrace;
  runtimeContext?: AgentRuntimeRunContext<CONTEXT>;
  readonly dependencies: RunExecutorDependencies<CONTEXT, TOOLS>;
  readonly input: RunExecutionInput<CONTEXT>;
  readonly state: RunExecutionState;
  readonly trace: RootTrace<CONTEXT, TOOLS> | undefined;
  readonly runStartedAt: number;
  readonly idleDeadline: ReturnType<typeof createIdleDeadline>;
  readonly executionSignal: AbortSignal;
  /**
   * Owned mutations of this run take their turn here.
   *
   * The assistant checkpoint and the model-request admission are written by
   * two independent schedules — the stream consumer and the native loop's
   * `AgentModelDriver` request admission — against one compare-and-set revision.
   */
  readonly serialize: MutationQueue;
  readonly operationLifecycle: ReturnType<typeof createAgentRunOperationLifecycle>;
}

/** A snapshot this run's own mutation produced becomes the one it continues from. */
export function adoptSnapshot(state: RunExecutionState, next: AgentSnapshot): void {
  state.snapshot = next;
  state.observedVersion = next.version;
  state.run = findRun(next.runs, state.run.id);
}

/**
 * The next transient sequence — taken only when something is published.
 *
 * It used to advance on every stream part, published or not, so a run's
 * first delta arrived as sequence 4 behind an unpublished `text-start`:
 * every subscriber's cursor saw a gap on the first delta of every run,
 * flagged a resync and stopped accumulating the text it was for.
 */
export function transientSequence(state: RunExecutionState): number {
  state.sequence += 1;
  return state.sequence;
}

export function billedUsage(state: RunExecutionState): AgentUsage | undefined {
  return state.abandonedUsage && state.modelUsage
    ? addUsage(state.abandonedUsage, state.modelUsage)
    : (state.abandonedUsage ?? state.modelUsage);
}

/**
 * What the run has cost so far: every model step and discarded attempt it was billed for,
 * plus the calls it caused outside a step, such as history compaction.
 */
export function runUsage(state: RunExecutionState): AgentUsage | undefined {
  const billed = billedUsage(state);
  return state.nonModelUsage && billed
    ? addUsage(state.nonModelUsage, billed)
    : (billed ?? state.nonModelUsage);
}

export function mergeProviderEnvelopes(
  current: AgentProviderEnvelope | undefined,
  next: AgentProviderEnvelope | undefined,
): AgentProviderEnvelope | undefined {
  if (!next) return current;
  if (!current || current.provider !== next.provider) return next;
  return {
    ...current,
    schemaVersion: next.schemaVersion,
    data: { ...current.data, ...next.data },
  };
}

export function updateReasoning(
  state: RunExecutionState,
  text: string,
  provider?: AgentProviderEnvelope,
  blockId?: string,
): void {
  const { parts } = state;
  const targetIndex =
    blockId !== undefined
      ? state.reasoningPartIndexes.get(blockId)
      : state.reasoningPartIndex;
  if (targetIndex === undefined) {
    const nextIndex = parts.length;
    state.reasoningPartIndex = nextIndex;
    if (blockId !== undefined) state.reasoningPartIndexes.set(blockId, nextIndex);
    parts.push(
      AgentMessagePartSchema.parse({
        type: 'reasoning',
        text,
        ...(provider && { provider }),
      }),
    );
    return;
  }
  const current = parts[targetIndex];
  if (current?.type !== 'reasoning') {
    throw new AgentRuntimeConflictError('reasoning accumulator');
  }
  state.reasoningPartIndex = targetIndex;
  const mergedProvider = mergeProviderEnvelopes(current.provider, provider);
  parts.splice(
    targetIndex,
    1,
    AgentMessagePartSchema.parse({
      ...current,
      text: current.text + text,
      ...(mergedProvider && { provider: mergedProvider }),
    }),
  );
}

export function updateTextBlock(
  state: RunExecutionState,
  text: string,
  provider?: AgentProviderEnvelope,
  blockId?: string,
): void {
  const { parts } = state;
  const targetIndex =
    blockId !== undefined ? state.textPartIndexes.get(blockId) : state.textPartIndex;
  if (
    targetIndex !== undefined &&
    (blockId !== undefined || targetIndex === parts.length - 1)
  ) {
    const current = parts[targetIndex];
    if (current?.type === 'text') {
      const mergedProvider = mergeProviderEnvelopes(current.provider, provider);
      parts.splice(
        targetIndex,
        1,
        AgentMessagePartSchema.parse({
          ...current,
          text: current.text + text,
          ...(mergedProvider && { provider: mergedProvider }),
        }),
      );
      return;
    }
  }
  if (text.length === 0 && provider === undefined) return;
  const nextIndex = parts.length;
  parts.push(
    AgentMessagePartSchema.parse({
      type: 'text',
      text,
      ...(provider && { provider }),
    }),
  );
  if (blockId !== undefined) state.textPartIndexes.set(blockId, nextIndex);
  else state.textPartIndex = nextIndex;
}

/** A tool call's new status, published after the checkpoint that holds it. */
export interface CheckpointedToolStatus {
  callId: string;
  toolName: string;
  status: 'started' | 'completed' | 'failed' | 'interrupted';
  input?: z.core.util.JSONType;
  output?: z.core.util.JSONType;
}

export function checkpoint<CONTEXT, TOOLS extends AgentToolSet>(
  execution: RunExecution<CONTEXT, TOOLS>,
  toolStatus?: CheckpointedToolStatus,
): Promise<void> {
  const { config, runtimeEpoch, publish, now } = execution.dependencies;
  const { state } = execution;
  return execution.serialize(async () => {
    state.assistant = AgentMessageSchema.parse({
      ...state.assistant,
      parts: state.parts,
      updatedAt: now().toISOString(),
    });
    const run = state.run;
    adoptSnapshot(
      state,
      appliedSnapshot(
        await config.store.checkpointRunAssistant({
          conversationId: run.conversationId,
          runId: run.id,
          expectedRevision: run.revision,
          ownerId: runtimeEpoch,
          ...(run.fencingToken !== undefined && { fencingToken: run.fencingToken }),
          assistant: state.assistant,
          usage: statedUsage(state.usage),
        }),
        'assistant checkpoint',
      ),
    );
    const checkpointMetrics = {
      // Always true here, and now for a reason rather than by construction:
      // a checkpoint is by definition taken before the provider has finished.
      partial: true,
      durationMs: performance.now() - execution.runStartedAt,
      usage: statedUsage(state.usage),
      ...(state.firstOutputAt !== undefined && {
        ttftMs: state.firstOutputAt - execution.runStartedAt,
      }),
    };
    await publish({
      type: 'assistant-checkpoint',
      eventId: agentDurableEventId(
        'assistant-checkpoint',
        state.run.id,
        state.observedVersion,
      ),
      conversationId: state.run.conversationId,
      runId: state.run.id,
      snapshotVersion: state.observedVersion,
      message: state.assistant,
      metrics: checkpointMetrics,
      emittedAt: now().toISOString(),
    });
    // Inside the same serialized step as the CAS: the status is never ahead of
    // the snapshot that holds it, and two statuses cannot share a version.
    if (toolStatus)
      await publish({
        type: 'tool-status',
        eventId: agentDurableEventId(
          'tool-status',
          state.run.id,
          state.observedVersion,
          `${toolStatus.callId}:${toolStatus.status}`,
        ),
        conversationId: state.run.conversationId,
        runId: state.run.id,
        snapshotVersion: state.observedVersion,
        ...toolStatus,
        emittedAt: now().toISOString(),
      });
  });
}
