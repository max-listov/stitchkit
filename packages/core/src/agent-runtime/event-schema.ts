import { z } from 'zod';
import { AgentRecordIdSchema } from '../durability/events';
import {
  type AgentDurableRuntimeEvent,
  isDurableAgentRuntimeEvent,
} from './event-durability';
import {
  AgentAssistantPlaceholderSchema,
  AgentMessageSchema,
  AgentProviderEnvelopeSchema,
  AgentRecordVersionSchema,
  AgentRunMetricsSchema,
  AgentRunOperationSchema,
  AgentRunSchema,
  AgentRunStateSchema,
  AgentTerminalReasonSchema,
  AgentTimestampSchema,
} from './schemas';

export const AgentAdmissionEventSchema = z.object({
  type: z.literal('admission'),
  eventId: AgentRecordIdSchema,
  conversationId: AgentRecordIdSchema,
  runId: AgentRecordIdSchema,
  snapshotVersion: AgentRecordVersionSchema,
  input: AgentMessageSchema,
  run: AgentRunSchema,
  assistant: z.union([AgentAssistantPlaceholderSchema, AgentMessageSchema]),
  emittedAt: AgentTimestampSchema,
});

const EventIdentitySchema = z.object({
  conversationId: AgentRecordIdSchema,
  runId: AgentRecordIdSchema,
  emittedAt: AgentTimestampSchema,
});

export const AgentTransientDeltaEventSchema = EventIdentitySchema.extend({
  type: z.literal('assistant-delta'),
  runtimeEpoch: z.string().min(1),
  sequence: z.int().nonnegative(),
  textDelta: z.string(),
});

const AgentTransientReasoningIdentitySchema = EventIdentitySchema.extend({
  runtimeEpoch: z.string().min(1),
  sequence: z.int().nonnegative(),
  provider: AgentProviderEnvelopeSchema.optional(),
});

export const AgentReasoningStartEventSchema =
  AgentTransientReasoningIdentitySchema.extend({
    type: z.literal('reasoning-start'),
  });
export const AgentReasoningDeltaEventSchema =
  AgentTransientReasoningIdentitySchema.extend({
    type: z.literal('reasoning-delta'),
    textDelta: z.string(),
  });
export const AgentReasoningEndEventSchema = AgentTransientReasoningIdentitySchema.extend({
  type: z.literal('reasoning-end'),
});
/**
 * A failed provider call is repeated: what it streamed is withdrawn. Without
 * this a subscriber concatenated the cut call's partial text with the
 * recovered answer. `withdrawn` is how many characters of transient text and
 * reasoning the cut call published — the tail of what the run published, so a
 * subscriber drops that many from the end and keeps the rest (earlier steps,
 * which stand). Counting from the end holds for a subscriber that joined
 * mid-run and saw only part of the run's deltas. Without `withdrawn`
 * everything transient this run published is withdrawn.
 */
export const AgentAttemptResetEventSchema = EventIdentitySchema.extend({
  type: z.literal('attempt-reset'),
  runtimeEpoch: z.string().min(1),
  sequence: z.int().nonnegative(),
  attempt: z.int().positive(),
  withdrawn: z
    .object({ text: z.int().nonnegative(), reasoning: z.int().nonnegative() })
    .optional(),
});
export const AgentCheckpointEventSchema = EventIdentitySchema.extend({
  type: z.literal('assistant-checkpoint'),
  eventId: AgentRecordIdSchema,
  snapshotVersion: AgentRecordVersionSchema,
  message: AgentMessageSchema,
  metrics: AgentRunMetricsSchema.optional(),
});
export const AgentRunStateEventSchema = EventIdentitySchema.extend({
  type: z.literal('run-state'),
  eventId: AgentRecordIdSchema,
  snapshotVersion: AgentRecordVersionSchema,
  state: AgentRunStateSchema,
});
export const AgentRunOperationEventSchema = EventIdentitySchema.extend({
  type: z.literal('run-operation'),
  eventId: AgentRecordIdSchema,
  snapshotVersion: AgentRecordVersionSchema,
  operation: AgentRunOperationSchema,
});
/**
 * A tool call started or settled. Durable: published only after the checkpoint
 * that put the call (and its result) in the assistant message, so a reader that
 * reconnects finds the same status in the snapshot and never loses one.
 */
export const AgentToolStatusEventSchema = EventIdentitySchema.extend({
  type: z.literal('tool-status'),
  eventId: AgentRecordIdSchema,
  snapshotVersion: AgentRecordVersionSchema,
  callId: AgentRecordIdSchema,
  toolName: z.string().min(1),
  status: z.enum(['started', 'completed', 'failed', 'interrupted']),
  input: z.json().optional(),
  output: z.json().optional(),
});
/** The longest progress message a run publishes; a longer one is cut to this. */
export const AGENT_TOOL_PROGRESS_MESSAGE_MAX = 280;

/**
 * What a running tool said about itself through `ctx.reportProgress` — the
 * same fields an MCP host receives. Transient like a text delta: it is for the
 * screen while the call runs, never part of the model's input or of the
 * durable history, and the call's terminal `tool-status` supersedes it.
 */
export const AgentToolProgressEventSchema = EventIdentitySchema.extend({
  type: z.literal('tool-progress'),
  runtimeEpoch: z.string().min(1),
  sequence: z.int().nonnegative(),
  callId: AgentRecordIdSchema,
  toolName: z.string().min(1),
  message: z.string().max(AGENT_TOOL_PROGRESS_MESSAGE_MAX).optional(),
  progress: z.number().optional(),
  total: z.number().optional(),
});
export const AgentTerminalEventSchema = EventIdentitySchema.extend({
  type: z.literal('terminal'),
  eventId: AgentRecordIdSchema,
  snapshotVersion: AgentRecordVersionSchema,
  reason: AgentTerminalReasonSchema,
  policyName: z.string().min(1).optional(),
  message: AgentMessageSchema,
  metrics: AgentRunMetricsSchema.optional(),
});

export const AgentRuntimeEventSchema = z.discriminatedUnion('type', [
  AgentAdmissionEventSchema,
  AgentTransientDeltaEventSchema,
  AgentReasoningStartEventSchema,
  AgentReasoningDeltaEventSchema,
  AgentReasoningEndEventSchema,
  AgentAttemptResetEventSchema,
  AgentCheckpointEventSchema,
  AgentRunStateEventSchema,
  AgentRunOperationEventSchema,
  AgentToolStatusEventSchema,
  AgentToolProgressEventSchema,
  AgentTerminalEventSchema,
]);
export type AgentRuntimeEvent = z.infer<typeof AgentRuntimeEventSchema>;
export type AgentRuntimePublisher = (event: AgentRuntimeEvent) => void | Promise<void>;

export const AgentRuntimeEventCursorSchema = z.object({
  snapshotVersion: AgentRecordVersionSchema.optional(),
  durableEventIds: z.array(AgentRecordIdSchema).optional(),
  runtimeEpoch: z.string().min(1).optional(),
  sequence: z.int().nonnegative().optional(),
});
export type AgentRuntimeEventCursor = z.infer<typeof AgentRuntimeEventCursorSchema>;
export interface AgentRuntimeCursorAdvance {
  status: 'accepted' | 'duplicate' | 'gap';
  cursor: AgentRuntimeEventCursor;
}

/** Detect duplicate or missing delivery so reconnect can reload the durable snapshot. */
export function advanceAgentRuntimeEventCursor(
  rawCursor: AgentRuntimeEventCursor,
  event: AgentRuntimeEvent,
): AgentRuntimeCursorAdvance {
  const cursor = AgentRuntimeEventCursorSchema.parse(rawCursor);
  if (isDurableAgentRuntimeEvent(event)) {
    const previous = cursor.snapshotVersion;
    const durableEventIds =
      previous === event.snapshotVersion ? (cursor.durableEventIds ?? []) : [];
    if (
      (previous !== undefined && event.snapshotVersion < previous) ||
      durableEventIds.includes(event.eventId)
    ) {
      return { status: 'duplicate', cursor };
    }
    return {
      status: 'accepted',
      cursor: {
        ...cursor,
        snapshotVersion: event.snapshotVersion,
        durableEventIds: [...durableEventIds, event.eventId],
      },
    };
  }
  const previousSequence =
    cursor.runtimeEpoch === event.runtimeEpoch ? cursor.sequence : undefined;
  if (previousSequence !== undefined && event.sequence <= previousSequence) {
    return { status: 'duplicate', cursor };
  }
  return {
    status:
      previousSequence !== undefined && event.sequence > previousSequence + 1
        ? 'gap'
        : 'accepted',
    cursor: { ...cursor, runtimeEpoch: event.runtimeEpoch, sequence: event.sequence },
  };
}

/** Stable identity for a post-CAS event; safe for outbox/dedup keys. */
export function agentDurableEventId(
  type: AgentDurableRuntimeEvent['type'],
  runId: string,
  snapshotVersion: number,
  /** What tells two events of one type and version apart (a tool status: its call and status). */
  subject?: string,
): string {
  return subject === undefined
    ? `${runId}:${type}:${snapshotVersion}`
    : `${runId}:${type}:${subject}:${snapshotVersion}`;
}
