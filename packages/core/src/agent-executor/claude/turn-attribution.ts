import type { ExecutorDelta } from '../vocabulary';
import type { ClaudeRecord } from './protocol';
import { satisfiedUserMessageUuids } from './result';

/** Whether a `result` is an empty zero-turn task-notification lifecycle marker that ends no turn. */
export function isEmptyTaskNotificationSuccess(record: ClaudeRecord): boolean {
  return (
    record.type === 'result' &&
    record.origin?.kind === 'task-notification' &&
    record.subtype === 'success' &&
    !record.is_error &&
    record.num_turns === 0 &&
    (record.result ?? '').length === 0 &&
    (record.terminal_reason === undefined || record.terminal_reason === 'completed')
  );
}

function hasToolResultBlock(record: Extract<ClaudeRecord, { type: 'user' }>): boolean {
  const content = record.message.content;
  if (!Array.isArray(content)) return false;
  return content.some((block) => block.type === 'tool_result');
}

/** Whether a wire record is a root-level turn frame that can open or belong to a root turn. */
export function isRootTurnStartRecord(record: ClaudeRecord): boolean {
  switch (record.type) {
    case 'stream_event':
    case 'assistant':
      return record.parent_tool_use_id == null;
    case 'user':
      return (
        !record.isReplay &&
        record.parent_tool_use_id == null &&
        hasToolResultBlock(record)
      );
    case 'system':
      return record.subtype === 'compact_boundary';
    case 'control_request':
    case 'result':
      return true;
    default:
      return false;
  }
}

/** Return every non-empty client prompt UUID echoed on a Claude record. */
export function recordEchoedUuids(record: ClaudeRecord): readonly string[] {
  if (
    record.type === 'system' ||
    record.type === 'assistant' ||
    record.type === 'stream_event' ||
    record.type === 'result'
  ) {
    return satisfiedUserMessageUuids(record) ?? [];
  }
  return [];
}

/** Build terminal deltas when `command_lifecycle` closes a pending host turn without a `result`. */
export function lifecycleCloseDeltas(
  turnId: string,
  state: 'cancelled' | 'completed',
  interruptRequested: boolean,
): { readonly outcome: 'interrupted' | 'failed'; readonly deltas: ExecutorDelta[] } {
  const raw = { source: 'claude', type: `command_lifecycle/${state}` };
  if (state === 'cancelled' && interruptRequested) {
    return {
      outcome: 'interrupted',
      deltas: [{ type: 'turn-end', turnId, itemId: 'end', raw, outcome: 'interrupted' }],
    };
  }
  const message =
    state === 'cancelled'
      ? 'The Claude turn was cancelled before starting'
      : 'Claude completed the command without starting a turn';
  return {
    outcome: 'failed',
    deltas: [
      { type: 'error', turnId, itemId: 'failure', raw, kind: 'staleTurn', message },
      { type: 'turn-end', turnId, itemId: 'end', raw, outcome: 'failed' },
    ],
  };
}
