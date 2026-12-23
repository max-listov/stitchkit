import type { z } from 'zod';
import {
  type AgentModelMessage,
  type AgentModelResponseFormat,
  AgentModelResponseFormatSchema,
} from '../../agent-parts/model';
import { assertTimerMs } from '../../internal/deadline';
import { assertPositiveSafeInteger } from '../../internal/positive-integer';
import { isRecord } from '../../internal/typed';
import { mapSubschemas } from '../../json-schema/keywords';
import type { AgentToolSet } from '../../tools/agent-tools';
import { zodToAgentInputJsonSchema } from '../../tools/define-agent-tool';
import type { AgentStepResult } from '../providers/models-driver-step';
import { stripStrictOptionalNulls } from '../providers/provider-json-schema';
import { isObjectSchemaType } from '../providers/provider-json-schema-strip';
import { addUsage } from '../runtime-internals';
import type { AgentUsage } from '../schemas';
import { statedUsage, unknownUsage } from '../schemas-usage-state';
import { assertAgentRetryPolicy } from './retry-policy';
import { createStandaloneStepPort, type EmitCompletePart } from './run-complete-port';
import { createCompleteTextStream } from './run-complete-stream';
import {
  type AgentCompleteStopPolicy,
  AgentStructuredOutputError,
  type CompleteObjectInput,
  type CompleteObjectResult,
  type CompleteTextInput,
  type CompleteTextResult,
  type CompleteTextStream,
  type StreamCompleteInput,
} from './run-complete-types';
import { assertStandaloneStepBarriers } from './run-step-barriers';
import { initialStepLoopState, runModelStepLoop } from './run-step-loop';
import { resolveIdleTimeoutMs } from './run-step-port';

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

async function runCompleteLoop<TOOLS extends AgentToolSet>(
  input: CompleteTextInput<TOOLS>,
  emitPart: EmitCompletePart | undefined,
  effectiveSignal: AbortSignal | undefined,
): Promise<CompleteTextResult> {
  const declaredTools = input.tools ? Object.keys(input.tools) : [];
  const maxSteps = input.maxSteps ?? (declaredTools.length > 0 ? 10 : 1);
  assertPositiveSafeInteger('completeText.maxSteps', maxSteps, RangeError);
  const idleTimeoutMs = resolveIdleTimeoutMs(input.idleTimeoutMs);
  assertTimerMs('completeText.idleTimeoutMs', idleTimeoutMs);
  if (input.retry) assertAgentRetryPolicy('completeText.retry', input.retry);
  assertCompleteStopPolicies(input.stopPolicies);
  assertStandaloneStepBarriers(input.stepBarriers);

  const initialMessages = resolveInitialMessages(input);
  const { port, stoppedByPolicy } = createStandaloneStepPort({
    input,
    initialMessages,
    maxSteps,
    idleTimeoutMs,
    emitPart,
    callerSignal: effectiveSignal,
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

/**
 * Peer-free single- or multi-step completion over any `AgentModelDriver` (no store required).
 * Supports multimodal messages, tools, `maxSteps`, `retry`, `stopPolicies`, `idleTimeoutMs`,
 * `onPart` streaming, `prepareStep`, `responseFormat`, `cacheControl`, and structured timings.
 */
export async function completeText<TOOLS extends AgentToolSet = AgentToolSet>(
  input: CompleteTextInput<TOOLS>,
): Promise<CompleteTextResult> {
  const onPart = input.onPart;
  return runCompleteLoop(
    input,
    onPart ? (part) => onPart(part) : undefined,
    input.signal,
  );
}

/**
 * Peer-free streaming single- or multi-step completion over any `AgentModelDriver`
 * (no `AgentRuntimeStore` required). Yields every model stream part, validated client tool
 * call/result/error, `attempt-reset`, `finish-step`, and final `finish` through a bounded
 * backpressure queue and resolves `result` upon settlement.
 */
export function streamComplete<TOOLS extends AgentToolSet = AgentToolSet>(
  input: StreamCompleteInput<TOOLS>,
): CompleteTextStream {
  return createCompleteTextStream(input, runCompleteLoop);
}

function closeStrictObjectNodes(node: Record<string, unknown>): Record<string, unknown> {
  const out = mapSubschemas(node, { schema: closeStrictObjectNodes });
  if (
    isObjectSchemaType(out.type) &&
    isRecord(out.properties) &&
    out.additionalProperties === undefined
  ) {
    out.additionalProperties = false;
  }
  return out;
}

/**
 * Peer-free structured-output completion over any `AgentModelDriver` (no store required).
 *
 * Projects the Zod schema through canonical `toJsonSchema(schema, 'input')`, strips
 * strict-mode optional `null`s prior to `schema.safeParse`, validates `schemaName`, and
 * raises typed `AgentStructuredOutputError` with full `steps` and `usage` on failure.
 */
export async function completeObject<
  TSchema extends z.ZodType,
  TOOLS extends AgentToolSet = AgentToolSet,
>(
  input: CompleteObjectInput<TSchema, TOOLS>,
): Promise<CompleteObjectResult<z.infer<TSchema>>> {
  const { schema, schemaName, schemaDescription, strict, ...rest } = input;
  const effectiveStrict = strict ?? true;
  const jsonSchema = zodToAgentInputJsonSchema(schema);
  const wireSchema = effectiveStrict ? closeStrictObjectNodes(jsonSchema) : jsonSchema;
  const responseFormat: AgentModelResponseFormat = AgentModelResponseFormatSchema.parse({
    type: 'json-schema',
    name: schemaName ?? 'output',
    schema: wireSchema,
    ...(schemaDescription !== undefined && { description: schemaDescription }),
    strict: effectiveStrict,
  });
  const textInput: CompleteTextInput<TOOLS> =
    rest.prompt !== undefined
      ? { ...rest, prompt: rest.prompt, responseFormat }
      : { ...rest, messages: rest.messages, responseFormat };
  const result = await completeText(textInput);
  const baseDetails = {
    finishReason: result.finishReason,
    rawText: result.text,
    usage: result.usage,
    steps: result.steps,
  };

  if (result.finishReason === 'length') {
    throw new AgentStructuredOutputError(
      'Structured output was truncated before completion (finishReason: length)',
      { ...baseDetails, reason: 'truncated' },
    );
  }
  if (result.finishReason === 'tool-calls') {
    throw new AgentStructuredOutputError(
      'Structured output did not complete before step limit or stop policy (finishReason: tool-calls)',
      { ...baseDetails, reason: 'tool-calls' },
    );
  }
  if (result.finishReason === 'content-filter') {
    throw new AgentStructuredOutputError(
      'Structured output was blocked by content filter (finishReason: content-filter)',
      { ...baseDetails, reason: 'content-filter' },
    );
  }
  if (result.finishReason === 'error') {
    throw new AgentStructuredOutputError(
      'Structured output stopped due to a provider error (finishReason: error)',
      { ...baseDetails, reason: 'provider-error' },
    );
  }
  if (result.finishReason === 'interrupted') {
    throw new AgentStructuredOutputError(
      'Structured output was interrupted before completion (finishReason: interrupted)',
      { ...baseDetails, reason: 'interrupted' },
    );
  }
  const trimmed = result.text.trim();
  if (trimmed.length === 0) {
    throw new AgentStructuredOutputError('Structured output was empty', {
      ...baseDetails,
      reason: 'empty',
    });
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(trimmed);
  } catch (cause) {
    throw new AgentStructuredOutputError('Structured output is not valid JSON', {
      ...baseDetails,
      reason: 'invalid-json',
      cause,
    });
  }
  const normalizedJson = effectiveStrict
    ? stripStrictOptionalNulls(parsedJson, jsonSchema)
    : parsedJson;
  const validated = schema.safeParse(normalizedJson);
  if (!validated.success) {
    throw new AgentStructuredOutputError('Structured output failed schema validation', {
      ...baseDetails,
      reason: 'schema-mismatch',
      cause: validated.error,
    });
  }
  return { ...result, object: validated.data };
}
