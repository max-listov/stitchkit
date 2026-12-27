import type { z } from 'zod';
import type { AgentToolSet } from '../../tools/agent-tools';
import { runCompleteLoop } from './run-complete-loop';
import { createCompleteTextStream } from './run-complete-stream';
import type {
  CompleteObjectInput,
  CompleteObjectResult,
  CompleteTextInput,
  CompleteTextResult,
  CompleteTextStream,
  StreamCompleteInput,
} from './run-complete-types';
import { createStructuredAnswer } from './run-structured-answer';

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
  const answer = createStructuredAnswer({
    schema,
    schemaName,
    schemaDescription,
    strict: strict ?? true,
  });
  const { responseFormat } = answer;
  const textInput: CompleteTextInput<TOOLS> =
    rest.prompt !== undefined
      ? { ...rest, prompt: rest.prompt, responseFormat }
      : { ...rest, messages: rest.messages, responseFormat };
  const result = await runCompleteLoop(textInput, input.onPart, input.signal, answer);
  const read = answer.read(result);
  if ('refusal' in read) throw read.refusal;
  return { ...result, object: read.object };
}
