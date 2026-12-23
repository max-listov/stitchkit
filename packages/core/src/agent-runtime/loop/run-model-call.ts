/**
 * One provider call of a durable run's step, as the runtime port handles it: what the call has
 * left in the draft, its stream (with the retry decision for an in-band failure), the
 * withdrawal of a discarded call and the announcement of the call that repeats it.
 */
import type { AgentToolSet } from '../../tools/agent-tools';
import { addUsage } from '../runtime-internals';
import type { AgentUsage } from '../schemas';
import { hasProviderOrigin } from './provider-origin';
import { providerToolActed } from './provider-stream-parts';
import type { ConsumedStepStream } from './provider-stream-segments';
import { checkpoint, type RunExecution, transientSequence } from './run-execution-state';
import type { AgentLoopEvent } from './run-loop-events';
import { streamStepWithIsolatedAbort } from './run-model-step';
import type { RunProviderLedger } from './run-provider-ledger';
import type { StepCall, StepCallOutcome } from './run-step-port';
import { resetStepTextTracking } from './run-stream-step-text';
import type { PreparedTurn } from './run-turn-preparation';

/** What one call in flight has left in the draft so far. */
export interface RuntimeCall {
  readonly partStart: number;
  /** Transient characters published before this call: what a repeat keeps. */
  readonly retained: { readonly text: number; readonly reasoning: number };
  draining: boolean;
  usage: AgentUsage | undefined;
  /** Whether a provider part of this call showed a tool has acted (`providerToolActed`). */
  invokedTool: boolean;
}

/** A call about to be sent: nothing of it is in the draft yet. */
export function startRuntimeCall<CONTEXT, TOOLS extends AgentToolSet>(
  execution: RunExecution<CONTEXT, TOOLS>,
): RuntimeCall {
  const { state } = execution;
  return {
    partStart: state.parts.length,
    retained: { ...state.transientChars },
    draining: false,
    usage: undefined,
    invokedTool: false,
  };
}

/** Stream one call; an in-band failure the loop retries drains it and keeps its usage. */
export async function streamRuntimeCall<CONTEXT, TOOLS extends AgentToolSet>(input: {
  readonly execution: RunExecution<CONTEXT, TOOLS>;
  readonly turn: PreparedTurn<CONTEXT, TOOLS>;
  readonly ledger: RunProviderLedger;
  readonly call: RuntimeCall;
  readonly step: StepCall;
  readonly emit: (event: AgentLoopEvent) => Promise<void>;
}): Promise<StepCallOutcome> {
  const { execution, call, step } = input;
  const stepStartedAt = performance.now();
  const retrying = (): StepCallOutcome => ({
    kind: 'retrying',
    ...(call.usage !== undefined && { usage: call.usage }),
  });
  let consumed: ConsumedStepStream;
  try {
    consumed = await streamStepWithIsolatedAbort({
      execution,
      turn: input.turn,
      ledger: input.ledger,
      effectiveDriver: step.driver,
      request: step.request,
      callId: step.callId,
      providerAttempt: step.attempt,
      stepStartedAt,
      stepModel: step.stepModel,
      attemptSignal: execution.executionSignal,
      isDraining: () => call.draining,
      onErrorPart: async (error) => {
        if (await step.retryOnFailure(error)) call.draining = true;
        return call.draining;
      },
      onAbandonedUsage: (usage) => {
        call.usage = addUsage(call.usage, usage);
      },
      onProviderPart: (part) => {
        if (providerToolActed(part)) call.invokedTool = true;
      },
      emit: input.emit,
    });
  } catch (error) {
    // The call already failed in-band and is being retried; a provider error while it
    // drains (a reset socket after `finish`) does not lose what its `finish` reported.
    if (
      !call.draining ||
      execution.executionSignal.aborted ||
      !hasProviderOrigin(error)
    ) {
      throw error;
    }
    return retrying();
  }
  if (call.draining) return retrying();
  return {
    kind: 'finished',
    consumed,
    stepStartedAt,
    responseFinishedAt: performance.now(),
  };
}

/** Cut what a discarded call left from the draft and checkpoint it. */
export async function withdrawRuntimeCall<CONTEXT, TOOLS extends AgentToolSet>(
  execution: RunExecution<CONTEXT, TOOLS>,
  call: RuntimeCall,
): Promise<void> {
  const { state } = execution;
  await execution.operationLifecycle.finish('failed');
  state.parts.splice(call.partStart);
  state.stepGuard = { text: '', toolFailed: false, reasoningChars: 0 };
  resetStepTextTracking(state);
  state.reasoningPartIndex = undefined;
  state.reasoningPartIndexes.clear();
  state.textPartIndex = undefined;
  state.textPartIndexes.clear();
  await checkpoint(execution);
  state.eventsSinceCheckpoint = 0;
}

/**
 * After the pause: record `retry/started` and tell subscribers how much transient text and
 * reasoning the discarded call published, so they drop that tail.
 */
export async function announceRuntimeRetry<CONTEXT, TOOLS extends AgentToolSet>(
  execution: RunExecution<CONTEXT, TOOLS>,
  call: RuntimeCall,
  attempt: number,
): Promise<void> {
  const { config, publish, now, runtimeEpoch } = execution.dependencies;
  const { state } = execution;
  await config.store.appendEvent({
    conversationId: state.run.conversationId,
    kind: 'retry/started',
    payload: { attempt },
  });
  await publish({
    type: 'attempt-reset',
    conversationId: state.run.conversationId,
    runId: state.run.id,
    runtimeEpoch,
    sequence: transientSequence(state),
    attempt,
    withdrawn: {
      text: state.transientChars.text - call.retained.text,
      reasoning: state.transientChars.reasoning - call.retained.reasoning,
    },
    emittedAt: now().toISOString(),
  });
  state.transientChars = { ...call.retained };
}
