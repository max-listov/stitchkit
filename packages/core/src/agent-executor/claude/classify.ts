import { nonEmptyString, safeJsonValue } from '../session-primitives';
import type { ExecutorDelta } from '../vocabulary';
import type { ClaudeRuntimeEvent } from './events';
import { isClaudeRuntimeSystemSubtype, parseClaudeRuntimeEvent } from './events-wire';
import {
  type ClaudeAssistantErrorFallback,
  extractAssistantErrorFallback,
  isSyntheticAssistantError,
} from './failure';
import {
  type ClaudeRecord,
  ClaudeRecordSchema,
  ClaudeUnknownRecordSchema,
} from './protocol';
import { type ClaudeAccumulatedUsage, classifyClaudeResult } from './result';

const MAX_MODEL_KEY_CHARS = 256;

/** What one turn has seen so far: which tool each call named, and whether it was asked to stop. */
export interface ClaudeTurnState {
  readonly turnId: string;
  readonly toolNames: Map<string, string>;
  interruptRequested: boolean;
  compactCount: number;
  primaryModel?: string;
  assistantError?: ClaudeAssistantErrorFallback;
  /** Initial user message UUID submitted by `startTurn`, when known. */
  initialClientId?: string;
  /** Mid-turn steer UUIDs sent on this turn whose `result` has not yet completed. */
  readonly pendingSteers: Set<string>;
  /** Steer UUIDs explicitly observed in `command_lifecycle` (`queued` / `started`). */
  readonly lifecyclePendingSteers: Set<string>;
  /** Usage accumulated across intermediate `result` records of a steered turn. */
  accumulatedUsage?: ClaudeAccumulatedUsage;
}

export function newClaudeTurnState(
  turnId: string,
  initialClientId?: string,
): ClaudeTurnState {
  return {
    turnId,
    toolNames: new Map(),
    interruptRequested: false,
    compactCount: 0,
    ...(initialClientId !== undefined && { initialClientId }),
    pendingSteers: new Set(),
    lifecyclePendingSteers: new Set(),
  };
}

/**
 * What a record means for the turn. Every record type and every system
 * subtype the driver knows has its verdict here; anything else is
 * `unhandled`, carried as an error delta with its type, never dropped
 * silently and never guessed at.
 */
export type ClaudeVerdict =
  | { kind: 'deltas'; deltas: ExecutorDelta[] }
  | {
      kind: 'request';
      delta: Extract<ExecutorDelta, { type: 'request' }>;
      input: unknown;
      /** Validated raw tool name when non-empty; `undefined` refuses session-scoped rules. */
      toolName: string | undefined;
      /** When `true`, the engine asked not to persist a session-scoped allow rule. */
      suppressSessionRule: boolean;
    }
  | {
      kind: 'end';
      deltas: ExecutorDelta[];
      outcome: 'completed' | 'interrupted' | 'failed';
    }
  | { kind: 'continue' }
  | { kind: 'steer-started-after-interrupt'; commandUuid: string }
  | { kind: 'limits'; info: Record<string, unknown> }
  | { kind: 'event'; event: ClaudeRuntimeEvent }
  | { kind: 'session'; sessionId: string; model?: string }
  | { kind: 'ignore'; reason: string }
  | UnhandledClaudeVerdict;

/**
 * A record this driver does not know. `refuse` names a control request the CLI waits on:
 * the session answers it with an error, so the CLI is never left waiting for an answer
 * nobody will give.
 */
interface UnhandledClaudeVerdict {
  kind: 'unhandled';
  delta: ExecutorDelta;
  refuse?: { requestId: string; message: string };
}

/** System subtypes that carry nothing for the turn. */
const QUIET_SYSTEM = new Set([
  'commands_changed',
  'hook_progress',
  'hook_response',
  'hook_started',
  'session_state_changed',
  'status',
  'thinking_tokens',
  // What the CLI writes for the list of sessions in the Claude apps, above all under Remote Control.
  // The SDK passes these on without a type.
  'post_turn_summary',
  'session_metadata',
  'task_summary',
]);
/** Record types of the same kind that have no subtype. */
const QUIET_TYPES = new Set(['active_goal', 'autocompact_state']);
/** Stream events whose content arrives in a delta or the final message. */
const QUIET_STREAM = new Set([
  'message_start',
  'message_delta',
  'message_stop',
  'content_block_start',
  'content_block_stop',
]);

function raw(type: string, subtype?: string) {
  return { source: 'claude', type: subtype === undefined ? type : `${type}/${subtype}` };
}

function unhandled(
  state: ClaudeTurnState,
  type: string,
  subtype?: string,
): UnhandledClaudeVerdict {
  return {
    kind: 'unhandled',
    delta: {
      type: 'error',
      turnId: state.turnId,
      itemId: `unhandled:${type}${subtype === undefined ? '' : `/${subtype}`}`,
      raw: raw(type, subtype),
      kind: 'unhandled',
      message: `Claude record ${type}${subtype === undefined ? '' : `/${subtype}`} is not known to this driver`,
    },
  };
}

function classifyClaudeAssistant(
  record: Extract<ClaudeRecord, { type: 'assistant' }>,
  state: ClaudeTurnState,
): Extract<ClaudeVerdict, { kind: 'deltas' }> {
  if (isSyntheticAssistantError(record)) {
    if (record.parent_tool_use_id == null) {
      state.assistantError = extractAssistantErrorFallback(record);
    }
    return { kind: 'deltas', deltas: [] };
  }
  if (record.parent_tool_use_id == null) {
    state.assistantError = undefined;
    const rootModel = nonEmptyString(record.message.model)
      ?.trim()
      .slice(0, MAX_MODEL_KEY_CHARS);
    if (rootModel !== undefined) state.primaryModel = rootModel;
  }
  const content = record.message.content;
  if (!Array.isArray(content)) return { kind: 'deltas', deltas: [] };
  const messageId = nonEmptyString(record.message.id) ?? 'assistant';
  const deltas: ExecutorDelta[] = [];
  content.forEach((block, index) => {
    if (block.type !== 'tool_use' || !('id' in block) || !('name' in block)) return;
    const itemId = `${messageId}:${index}`;
    const callId = nonEmptyString(block.id) ?? itemId;
    const toolName = nonEmptyString(block.name) ?? 'unknown';
    state.toolNames.set(callId, toolName);
    deltas.push({
      type: 'tool-call',
      turnId: state.turnId,
      itemId,
      raw: raw('assistant', 'tool_use'),
      callId,
      toolName,
      input: safeJsonValue(
        'input' in block && block.input !== undefined ? block.input : null,
      ),
    });
  });
  return { kind: 'deltas', deltas };
}

export function classifyClaudeRecord(
  value: unknown,
  state: ClaudeTurnState,
): ClaudeVerdict {
  const parsed = ClaudeRecordSchema.safeParse(value);
  if (!parsed.success) {
    const shape = ClaudeUnknownRecordSchema.safeParse(value);
    const type = shape.success ? shape.data.type : 'invalid';
    return QUIET_TYPES.has(type)
      ? { kind: 'ignore', reason: type }
      : unhandled(state, type);
  }
  const record = parsed.data;
  switch (record.type) {
    case 'system':
      if (record.subtype === 'init' && record.session_id !== undefined) {
        return {
          kind: 'session',
          sessionId: record.session_id,
          ...(record.model !== undefined && { model: record.model }),
        };
      }
      if (record.subtype === 'compact_boundary') {
        state.compactCount += 1;
        const compactId =
          nonEmptyString(record.uuid) ?? `${state.turnId}:${state.compactCount}`;
        return {
          kind: 'deltas',
          deltas: [
            {
              type: 'window',
              turnId: state.turnId,
              itemId: `compact:${compactId}`,
              raw: raw('system', 'compact_boundary'),
              reset: 'context',
            },
          ],
        };
      }
      if (isClaudeRuntimeSystemSubtype(record.subtype)) {
        const event = parseClaudeRuntimeEvent(record);
        return event !== undefined
          ? { kind: 'event', event }
          : unhandled(state, 'system', record.subtype);
      }
      return QUIET_SYSTEM.has(record.subtype)
        ? { kind: 'ignore', reason: `system/${record.subtype}` }
        : unhandled(state, 'system', record.subtype);
    case 'user': {
      if (record.isReplay) return { kind: 'ignore', reason: 'the echo of the input' };
      const content = record.message.content;
      if (typeof content === 'string')
        return { kind: 'ignore', reason: 'a note the CLI addressed to itself' };
      const deltas: ExecutorDelta[] = [];
      content.forEach((block, index) => {
        if (block.type !== 'tool_result' || !('tool_use_id' in block)) return;
        const callId = nonEmptyString(block.tool_use_id) ?? `result-${index}`;
        deltas.push({
          type: 'tool-result',
          turnId: state.turnId,
          itemId: `result:${callId}`,
          raw: raw('user', 'tool_result'),
          callId,
          toolName: state.toolNames.get(callId) ?? 'unknown',
          outcome: 'is_error' in block && block.is_error === true ? 'error' : 'success',
          ...('content' in block &&
            block.content !== undefined && {
              output: safeJsonValue(block.content),
            }),
        });
      });
      return { kind: 'deltas', deltas };
    }
    case 'assistant':
      return classifyClaudeAssistant(record, state);
    case 'stream_event': {
      const event = record.event;
      if (event.type === 'content_block_delta' && event.delta !== undefined) {
        const itemId = `${record.api_message_id ?? 'message'}:${event.index ?? 0}`;
        const delta = event.delta;
        if (delta.type === 'text_delta' && 'text' in delta) {
          return {
            kind: 'deltas',
            deltas: [
              {
                type: 'text',
                turnId: state.turnId,
                itemId,
                raw: raw('stream_event', 'text_delta'),
                text: String(delta.text),
              },
            ],
          };
        }
        if (delta.type === 'thinking_delta' && 'thinking' in delta) {
          return {
            kind: 'deltas',
            deltas: [
              {
                type: 'reasoning',
                turnId: state.turnId,
                itemId,
                raw: raw('stream_event', 'thinking_delta'),
                text: String(delta.thinking),
              },
            ],
          };
        }
        return {
          kind: 'ignore',
          reason: `stream_event/${delta.type}: arrives in the final message`,
        };
      }
      return QUIET_STREAM.has(event.type)
        ? { kind: 'ignore', reason: `stream_event/${event.type}` }
        : unhandled(state, 'stream_event', event.type);
    }
    case 'result':
      return classifyClaudeResult(record, state);
    case 'rate_limit_event':
      return { kind: 'limits', info: record.rate_limit_info };
    case 'control_request': {
      const request = record.request;
      if (request.subtype !== 'can_use_tool' || request.tool_name === undefined) {
        return {
          ...unhandled(state, 'control_request', request.subtype),
          refuse: {
            requestId: record.request_id,
            message: `Claude control request ${request.subtype} is not known to this driver`,
          },
        };
      }
      const callId = nonEmptyString(request.tool_use_id);
      const rawToolName = nonEmptyString(request.tool_name);
      return {
        kind: 'request',
        input: request.input ?? null,
        toolName: rawToolName,
        suppressSessionRule: request.suppress_always_allow_rule === true,
        delta: {
          type: 'request',
          turnId: state.turnId,
          itemId: `request:${record.request_id}`,
          raw: raw('control_request', 'can_use_tool'),
          interactionId: record.request_id,
          kind: 'approval',
          toolName: rawToolName ?? 'tool',
          ...(callId !== undefined && { callId }),
          ...(request.input !== undefined && { input: request.input }),
        },
      };
    }
    case 'control_response':
      return { kind: 'ignore', reason: 'the answer to a request the executor sent' };
    case 'command_lifecycle': {
      const cmdUuid = nonEmptyString(record.command_uuid);
      if (cmdUuid !== undefined && state.pendingSteers.has(cmdUuid)) {
        if (record.state === 'queued') {
          state.lifecyclePendingSteers.add(cmdUuid);
        } else if (record.state === 'started') {
          state.lifecyclePendingSteers.add(cmdUuid);
          if (state.interruptRequested) {
            return { kind: 'steer-started-after-interrupt', commandUuid: cmdUuid };
          }
        } else if (record.state === 'completed' || record.state === 'cancelled') {
          state.lifecyclePendingSteers.delete(cmdUuid);
          state.pendingSteers.delete(cmdUuid);
        }
      }
      return { kind: 'ignore', reason: `the input's own lifecycle (${record.state})` };
    }
    case 'tool_progress': {
      const event = parseClaudeRuntimeEvent(record);
      return event !== undefined
        ? { kind: 'event', event }
        : unhandled(state, 'tool_progress');
    }
  }
}
