import { linkAbortSignals } from '../../internal/abort-race';
import type { AgentToolSet } from '../../tools/agent-tools';
import type {
  AgentModelDriver,
  AgentModelRequest,
  AgentModelStream,
  AgentModelStreamPart,
} from '../providers/models-driver';
import type { AgentUsage } from '../schemas';
import { markProviderOrigin } from './provider-origin';
import type { ConsumedStepStream } from './provider-stream-segments';
import type { RunExecution } from './run-execution-state';
import { failureThisRuntimeOwns } from './run-failure';
import type { AgentLoopEvent } from './run-loop-events';
import { consumeModelStepStream } from './run-model-stream';
import type { RunProviderLedger } from './run-provider-ledger';
import type { RecordedStep } from './run-step-port';
import type { buildStepRequest } from './run-step-prepare';
import {
  flushHeldStepTextWithOutcome,
  type HeldStepTextSegmentOverride,
} from './run-stream-step-text';
import type { StepToolExecutionResult } from './run-tool-slots';
import type { PreparedTurn } from './run-turn-preparation';

/** The durable `finish-step` event of a recorded step. */
export function finishStepEvent(step: RecordedStep): AgentLoopEvent {
  const { consumed, finishPart, stepResult, resolvedResponseId, stepUsage, timings } =
    step;
  return {
    type: 'finish-step',
    finishReason: finishPart.finishReason,
    ...(finishPart.rawFinishReason !== undefined && {
      rawFinishReason: finishPart.rawFinishReason,
    }),
    responseId: resolvedResponseId,
    ...(consumed.responseModelId !== undefined && {
      responseModelId: consumed.responseModelId,
    }),
    ...(consumed.responseTimestamp !== undefined && {
      responseTimestamp: consumed.responseTimestamp,
    }),
    ...(finishPart.responseProvider !== undefined && {
      responseProvider: finishPart.responseProvider,
    }),
    toolCallCount: stepResult.toolCalls.length,
    usage: stepUsage,
    ...(finishPart.costDetails !== undefined && { costDetails: finishPart.costDetails }),
    timings,
  };
}

/** Held step text settled with the step's outcome, when text is held until tools finish. */
export async function settleHeldStepText<CONTEXT, TOOLS extends AgentToolSet>(
  execution: RunExecution<CONTEXT, TOOLS>,
  input: {
    readonly finishPart: NonNullable<ConsumedStepStream['finishPart']>;
    readonly consumed: ConsumedStepStream;
    readonly toolExecution: StepToolExecutionResult;
  },
): Promise<readonly HeldStepTextSegmentOverride[] | undefined> {
  if (execution.dependencies.config.loop?.stepBarriers?.stepText !== 'after-tools') {
    return undefined;
  }
  const flushed = await flushHeldStepTextWithOutcome(execution, false, {
    finishReason: input.finishPart.finishReason,
    toolCalls: [...input.consumed.providerToolCalls, ...input.toolExecution.toolCalls],
    toolResults: [
      ...input.consumed.providerToolResults,
      ...input.toolExecution.toolResults,
    ],
  });
  return flushed.segmentOverrides;
}

async function openStepStream<CONTEXT, TOOLS extends AgentToolSet>(
  execution: RunExecution<CONTEXT, TOOLS>,
  driver: AgentModelDriver,
  request: ReturnType<typeof buildStepRequest>,
  stepSignal: AbortSignal,
): Promise<AgentModelStream> {
  execution.idleDeadline.start();
  try {
    return await driver.stream(request, stepSignal);
  } catch (error) {
    execution.idleDeadline.stop();
    if (
      failureThisRuntimeOwns(error) === undefined &&
      !execution.executionSignal.aborted
    ) {
      throw markProviderOrigin(error);
    }
    throw error;
  }
}

export async function streamStepWithIsolatedAbort<
  CONTEXT,
  TOOLS extends AgentToolSet,
>(input: {
  execution: RunExecution<CONTEXT, TOOLS>;
  turn: PreparedTurn<CONTEXT, TOOLS>;
  ledger: RunProviderLedger;
  effectiveDriver: AgentModelDriver;
  request: AgentModelRequest;
  callId: string;
  providerAttempt: number;
  stepStartedAt: number;
  stepModel: { readonly modelId: string; readonly provider: string };
  attemptSignal: AbortSignal;
  isDraining: () => boolean;
  onErrorPart: (error: unknown) => Promise<boolean>;
  onAbandonedUsage: (usage: AgentUsage) => void;
  onProviderPart: (part: AgentModelStreamPart) => void;
  emit: (event: AgentLoopEvent) => Promise<void>;
}): Promise<ConsumedStepStream> {
  const stepAbort = new AbortController();
  const stepLink = linkAbortSignals(input.attemptSignal, stepAbort.signal);
  try {
    const modelStream = await openStepStream(
      input.execution,
      input.effectiveDriver,
      input.request,
      stepLink.signal,
    );
    return await consumeModelStepStream({
      execution: input.execution,
      turn: input.turn,
      ledger: input.ledger,
      callId: input.callId,
      providerAttempt: input.providerAttempt,
      stepStartedAt: input.stepStartedAt,
      stepModel: input.stepModel,
      isDraining: input.isDraining,
      onErrorPart: input.onErrorPart,
      onAbandonedUsage: input.onAbandonedUsage,
      onProviderPart: input.onProviderPart,
      abortStepStream: () =>
        stepAbort.abort(new Error('Agent runtime released step provider stream')),
      modelStream,
      emit: input.emit,
    });
  } finally {
    stepLink.release();
  }
}
