/** The body shared by `completeText`, `streamComplete` and `completeObject`: check, run, sum up. */
import type { AgentModelMessage } from '../../agent-parts/model';
import { assertTimerMs } from '../../internal/deadline';
import { assertPositiveSafeInteger } from '../../internal/positive-integer';
import type { AgentToolSet } from '../../tools/agent-tools';
import type { AgentStepResult } from '../providers/models-driver-step';
import { addUsage } from '../runtime-internals';
import type { AgentUsage } from '../schemas';
import { statedUsage, unknownUsage } from '../schemas-usage-state';
import { assertAgentRetryPolicy } from './retry-policy';
import { createStandaloneStepPort, type EmitCompletePart } from './run-complete-port';
import type {
  AgentCompleteStopPolicy,
  CompleteTextInput,
  CompleteTextResult,
} from './run-complete-types';
import { assertStandaloneStepBarriers } from './run-step-barriers';
import { initialStepLoopState, runModelStepLoop } from './run-step-loop';
import { resolveIdleTimeoutMs } from './run-step-port';
import type { StructuredAnswer } from './run-structured-answer';
import { assertToolSwitchOffPolicy } from './run-tool-switch-off';

function resolveInitialMessages(input: {
  readonly prompt?: string;
  readonly messages?: readonly AgentModelMessage[];
}): AgentModelMessage[] {
  if (input.prompt !== undefined && input.messages !== undefined) {
    throw new TypeError('completeText accepts either prompt or messages, not both');
  }
  if (input.messages !== undefined) return [...input.messages];
  if (input.prompt !== undefined) return [{ role: 'user', content: input.prompt }];
  throw new TypeError('completeText requires either prompt or messages');
}

function assertCompleteStopPolicies(
  policies: readonly AgentCompleteStopPolicy[] | undefined,
): void {
  if (!policies) return;
  const names = new Set<string>();
  for (const policy of policies) {
    if (!policy.name || names.has(policy.name)) {
      throw new TypeError('completeText stop policy names must be non-empty and unique');
    }
    names.add(policy.name);
  }
}

async function finalizeCompleteResult(params: {
  readonly steps: readonly AgentStepResult[];
  readonly responseMessages: readonly AgentModelMessage[];
  readonly totalUsage: AgentUsage | undefined;
  readonly stoppedByPolicy: string | undefined;
  readonly emitPart: EmitCompletePart | undefined;
  readonly effectiveSignal: AbortSignal | undefined;
}): Promise<CompleteTextResult> {
  const {
    steps,
    responseMessages,
    totalUsage,
    stoppedByPolicy,
    emitPart,
    effectiveSignal,
  } = params;
  const lastStep = steps.at(-1);
  const finalUsage = statedUsage(totalUsage ?? unknownUsage());
  const finalFinishReason = lastStep?.finishReason ?? 'other';
  await emitPart?.(
    {
      type: 'finish',
      finishReason: finalFinishReason,
      ...(lastStep?.rawFinishReason !== undefined && {
        rawFinishReason: lastStep.rawFinishReason,
      }),
      usage: finalUsage,
      ...(lastStep !== undefined && {
        response: {
          id: lastStep.response.id,
          ...(lastStep.response.modelId !== undefined && {
            modelId: lastStep.response.modelId,
          }),
          ...(lastStep.response.timestamp !== undefined && {
            timestamp: lastStep.response.timestamp,
          }),
        },
      }),
    },
    effectiveSignal,
  );
  return {
    text: lastStep?.text ?? '',
    finishReason: finalFinishReason,
    ...(lastStep?.rawFinishReason !== undefined && {
      rawFinishReason: lastStep.rawFinishReason,
    }),
    usage: finalUsage,
    steps,
    responseMessages,
    ...(stoppedByPolicy !== undefined && { stoppedByPolicy }),
  };
}

/**
 * Run one completion to its result. `emitPart` hands parts to a reader as they arrive;
 * `answer` is what the last step has to be, when the caller asked for an object.
 */
export async function runCompleteLoop<TOOLS extends AgentToolSet>(
  input: CompleteTextInput<TOOLS>,
  emitPart: EmitCompletePart | undefined,
  effectiveSignal: AbortSignal | undefined,
  answer?: StructuredAnswer<unknown>,
): Promise<CompleteTextResult> {
  const declaredTools = input.tools ? Object.keys(input.tools) : [];
  const maxSteps = input.maxSteps ?? (declaredTools.length > 0 ? 10 : 1);
  assertPositiveSafeInteger('completeText.maxSteps', maxSteps, RangeError);
  const idleTimeoutMs = resolveIdleTimeoutMs(input.idleTimeoutMs);
  assertTimerMs('completeText.idleTimeoutMs', idleTimeoutMs);
  assertTimerMs(
    'completeText.fallback.firstPartTimeoutMs',
    input.fallback?.firstPartTimeoutMs,
  );
  if (input.retry) assertAgentRetryPolicy('completeText.retry', input.retry);
  assertCompleteStopPolicies(input.stopPolicies);
  assertStandaloneStepBarriers(input.stepBarriers);
  assertToolSwitchOffPolicy('completeText.switchOffTool', input.switchOffTool);

  const initialMessages = resolveInitialMessages(input);
  const { port, stoppedByPolicy } = createStandaloneStepPort({
    input,
    initialMessages,
    maxSteps,
    idleTimeoutMs,
    emitPart,
    callerSignal: effectiveSignal,
    ...(answer !== undefined && { answer }),
  });
  const state = initialStepLoopState(initialMessages, port.initialInstructions);
  await runModelStepLoop(port, state);
  return finalizeCompleteResult({
    steps: state.steps,
    responseMessages: state.responseMessages,
    totalUsage:
      state.discardedUsage !== undefined
        ? addUsage(state.stepUsage, state.discardedUsage)
        : state.stepUsage,
    stoppedByPolicy: stoppedByPolicy(),
    emitPart,
    effectiveSignal,
  });
}
