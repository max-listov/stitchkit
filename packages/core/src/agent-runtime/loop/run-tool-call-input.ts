/**
 * A provider's tool call, resolved against the step's active tools: the tool it names, its
 * input parsed and validated — or why not, after the application's `repairToolCall` had its
 * one chance to rewrite it.
 */
import type { AgentModelMessage } from '../../agent-parts/model';
import type { AgentProviderEnvelope } from '../../agent-parts/parts';
import type { AgentTool, AgentToolSet } from '../../tools/agent-tools';
import type { AgentToolCallRepairFunction } from '../providers/models-driver-step';
import { AgentInvalidToolInputError, AgentUnknownToolError } from './run-tool-errors';

export interface RawProviderToolCall {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly input: string;
  readonly providerExecuted?: boolean;
  readonly dynamic?: boolean;
  readonly provider?: AgentProviderEnvelope;
}

/** A tool call resolved to its tool and input, or the refusal it ends in. */
export type ToolCallResolution =
  | { ok: true; toolName: string; tool: AgentTool; parsedInput: unknown }
  | {
      ok: false;
      kind: 'unknown-tool' | 'invalid-input';
      toolName: string;
      parsedInput: unknown;
      error: AgentUnknownToolError | AgentInvalidToolInputError;
    };

function parseJsonArgs(
  raw: string,
): { ok: true; value: unknown } | { ok: false; error: unknown } {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { ok: true, value: {} };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch (error) {
    return { ok: false, error };
  }
}

export async function resolveToolCallInput(input: {
  raw: RawProviderToolCall;
  tools: AgentToolSet;
  activeTools: readonly string[];
  messages: readonly AgentModelMessage[];
  repairToolCall: AgentToolCallRepairFunction | undefined;
}): Promise<ToolCallResolution> {
  const activeSet = new Set(input.activeTools);
  const attemptResolve = async (
    name: string,
    rawArgs: string,
  ): Promise<ToolCallResolution> => {
    const tool =
      activeSet.has(name) && Object.hasOwn(input.tools, name)
        ? input.tools[name]
        : undefined;
    if (!tool) {
      return {
        ok: false,
        kind: 'unknown-tool',
        toolName: name,
        parsedInput: rawArgs,
        error: new AgentUnknownToolError(name, { activeTools: input.activeTools }),
      };
    }
    const json = parseJsonArgs(rawArgs);
    if (!json.ok) {
      return {
        ok: false,
        kind: 'invalid-input',
        toolName: name,
        parsedInput: rawArgs,
        error: new AgentInvalidToolInputError(name, {
          reason: 'invalid-json',
          cause: json.error,
        }),
      };
    }
    if (tool.parseInput) {
      const checked = await tool.parseInput(json.value);
      if (!checked.ok) {
        return {
          ok: false,
          kind: 'invalid-input',
          toolName: name,
          parsedInput: json.value,
          error: new AgentInvalidToolInputError(name, {
            reason: 'validation-failed',
            cause: checked.error,
          }),
        };
      }
      return { ok: true, toolName: name, tool, parsedInput: checked.value };
    }
    return { ok: true, toolName: name, tool, parsedInput: json.value };
  };

  const first = await attemptResolve(input.raw.toolName, input.raw.input);
  if (first.ok || !input.repairToolCall) return first;
  const repaired = await input.repairToolCall({
    toolCall: {
      toolCallId: input.raw.toolCallId,
      toolName: input.raw.toolName,
      input: input.raw.input,
    },
    activeTools: input.activeTools,
    tools: input.tools,
    messages: input.messages,
    error: { kind: first.kind, toolName: first.toolName, cause: first.error },
  });
  if (!repaired) return first;
  // Repaired calls remain bound by `activeTools` so a repair hook cannot bypass inactive-tool fencing.
  return attemptResolve(repaired.toolName, repaired.input);
}
