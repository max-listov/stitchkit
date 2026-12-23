import {
  type AgentRecordedToolModelOutput,
  AgentRecordedToolModelOutputSchema,
  type AgentToolModelOutput,
} from '../agent-parts/model';
import {
  describeJsonRefusal,
  type JsonValue,
  projectJson,
} from '../internal/json-stringify';
import { AgentToolError } from '../tools/agent-tool-error';

/**
 * Read a tool's final output back as `JSON.stringify` writes it — what the model and the run
 * record carry. An output it cannot write fails the call, naming the tool and the field, instead
 * of reaching the model as anything else; the message says the tool ran, so the model does not
 * take the failure for a call that never happened.
 */
export function projectToolOutput(
  toolName: string,
  output: unknown,
  what = 'output',
): JsonValue {
  const projected = projectJson(output);
  if (projected.ok) return projected.value;
  throw new AgentToolError({
    message: `Tool "${toolName}" ran, but its ${what} cannot be sent as JSON: ${describeJsonRefusal(projected.refusal)}`,
  });
}

/** A `toModelOutput` JSON value, read back the same way: it is what a later turn reads too. */
export function projectModelOutput(
  toolName: string,
  output: AgentToolModelOutput,
): AgentToolModelOutput {
  if (output.type !== 'json' && output.type !== 'error-json') return output;
  return {
    ...output,
    value: projectToolOutput(toolName, output.value, 'toModelOutput value'),
  };
}

/**
 * The model's copy of a tool output read back as JSON, when the tool has no `toModelOutput`: the
 * live step and a later turn reading the record both send this.
 */
export function defaultToolWireOutput(output: JsonValue): AgentToolModelOutput {
  if (typeof output === 'string') return { type: 'text', value: output };
  return { type: 'json', value: output };
}

/**
 * What `toModelOutput` showed the model, in the form the run record keeps — or nothing, when it
 * holds a file part or is not a model output at all; a later turn then presents the record anew.
 */
export function recordedModelOutput(
  output: unknown,
): AgentRecordedToolModelOutput | undefined {
  const json = projectJson(output);
  if (!json.ok) return undefined;
  const parsed = AgentRecordedToolModelOutputSchema.safeParse(json.value);
  return parsed.success ? parsed.data : undefined;
}

/**
 * The detail of a failed call as the model reads it and the record keeps it: the error's own
 * output, or its message when JSON cannot carry that output (`AgentToolError` then says
 * `Tool execution failed`).
 */
export function agentToolErrorDetail(error: AgentToolError): JsonValue {
  const detail = projectJson(error.output);
  return detail.ok ? detail.value : { message: error.message };
}
