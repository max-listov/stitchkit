import type { AgentToolModelOutput } from '../../agent-parts/model';
import { AppError } from '../../contract/errors';
import { assertPositiveSafeInteger } from '../../internal/positive-integer';
import { isAgentToolError } from '../../tools/agent-tool-error';
import type { AgentStepToolResult } from '../providers/models-driver-step';
import {
  AgentInvalidToolInputError,
  AgentToolSwitchedOffError,
  AgentUnknownToolError,
} from './run-tool-errors';

/** A settled client tool outcome inspected by {@link AgentToolSwitchOffPolicy.failureOf}. */
export type AgentToolSwitchOffPart =
  | AgentStepToolResult
  | {
      readonly type: 'tool-error';
      readonly toolCallId: string;
      readonly toolName: string;
      readonly input: unknown;
      readonly error: unknown;
    };

/**
 * Policy for switching off one repeatedly failing tool for the rest of an answer while keeping
 * its declaration in the model's tool list (preserving provider prompt cache) and letting all
 * other tools continue.
 */
export interface AgentToolSwitchOffPolicy {
  /** Number of consecutive identical failures of one tool before it is switched off. */
  readonly afterFailures: number;
  /**
   * Optional classifier for tools that return failures as normal results or custom error shapes.
   * Return a non-empty failure key string to count the call as a failure, or `undefined` to treat
   * a `tool-result` as success (for a `tool-error`, `undefined` falls back to default classification).
   */
  readonly failureOf?: (part: AgentToolSwitchOffPart) => string | undefined;
}

/** Snapshot of a tool that has been switched off for the remainder of the current answer. */
export interface SwitchedOffToolState {
  readonly reason: string;
  readonly failures: number;
}

/** Per-run tracker of consecutive identical tool failures and latched switch-offs. */
export interface ToolSwitchOffTracker {
  isSwitchedOff(toolName: string): SwitchedOffToolState | undefined;
  /** Count one settled call; returns the state only for the failure that switches the tool off. */
  recordPart(part: AgentToolSwitchOffPart): SwitchedOffToolState | undefined;
}

/** Validate `switchOffTool` eagerly before any model call or run is admitted. */
export function assertToolSwitchOffPolicy(
  label: string,
  policy: AgentToolSwitchOffPolicy | undefined,
): void {
  if (policy === undefined) return;
  assertPositiveSafeInteger(`${label}.afterFailures`, policy.afterFailures, RangeError);
  if (policy.failureOf !== undefined && typeof policy.failureOf !== 'function') {
    throw new TypeError(`${label}.failureOf must be a function`);
  }
}

/** Default failure classifier for `tool-error` parts when `failureOf` does not name a key. */
export function defaultToolFailureReason(error: unknown): string {
  if (
    error instanceof AgentInvalidToolInputError ||
    error instanceof AgentUnknownToolError
  ) {
    return 'invalid-tool-call';
  }
  if (isAgentToolError(error)) {
    const code =
      typeof error.output.error === 'string' && error.output.error.length > 0
        ? error.output.error
        : typeof error.output.code === 'string' && error.output.code.length > 0
          ? error.output.code
          : undefined;
    return code ?? 'AgentToolError';
  }
  if (error instanceof AppError) return error.code;
  if (error instanceof Error && error.name.length > 0) return error.name;
  return 'Error';
}

/** Track per-tool consecutive identical failure streaks across all steps of one answer. */
export function createToolSwitchOffTracker(
  policy: AgentToolSwitchOffPolicy,
): ToolSwitchOffTracker {
  const streaks = new Map<string, { readonly reason: string; count: number }>();
  const switchedOff = new Map<string, SwitchedOffToolState>();

  return {
    isSwitchedOff(toolName) {
      return switchedOff.get(toolName);
    },
    recordPart(part) {
      if (switchedOff.has(part.toolName)) return undefined;
      if (part.type === 'tool-error' && part.error instanceof AgentToolSwitchedOffError) {
        return undefined;
      }
      const custom = policy.failureOf?.(part);
      const reason =
        typeof custom === 'string' && custom.length > 0
          ? custom
          : part.type === 'tool-error'
            ? defaultToolFailureReason(part.error)
            : undefined;
      if (reason === undefined) {
        streaks.delete(part.toolName);
        return undefined;
      }
      const prev = streaks.get(part.toolName);
      const count = prev && prev.reason === reason ? prev.count + 1 : 1;
      streaks.set(part.toolName, { reason, count });
      if (count >= policy.afterFailures) {
        const latched: SwitchedOffToolState = { reason, failures: count };
        switchedOff.set(part.toolName, latched);
        return latched;
      }
      return undefined;
    },
  };
}

/** Append the switched-off notice onto the N-th real failure sent back to the model. */
export function appendSwitchedOffNotice(
  output: AgentToolModelOutput,
  toolName: string,
  reason: string,
  failures: number,
): AgentToolModelOutput {
  const notice = `Tool "${toolName}" failed ${failures} times in a row with "${reason}" and is switched off for the rest of this answer. Do not call it again.`;
  switch (output.type) {
    case 'text':
    case 'error-text':
      return {
        ...output,
        value: output.value.length > 0 ? `${output.value}\n\n${notice}` : notice,
      };
    case 'json':
      return { type: 'text', value: `${JSON.stringify(output.value)}\n\n${notice}` };
    case 'error-json':
      return {
        type: 'error-text',
        value: `${JSON.stringify(output.value)}\n\n${notice}`,
      };
    case 'content':
      return { ...output, value: [...output.value, { type: 'text', text: notice }] };
    case 'execution-denied':
      return {
        ...output,
        reason: output.reason ? `${output.reason}\n\n${notice}` : notice,
      };
  }
}
