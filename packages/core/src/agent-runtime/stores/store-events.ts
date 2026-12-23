import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  type AgentStoreEventEnvelope,
  AgentStoreEventEnvelopeSchema,
  AgentStoreEventKindSchema,
  type AppendAgentStoreEvent,
  AppendAgentStoreEventSchema,
} from '../../durability/events';
import { canonicalZodJson } from '../../primitives/canonical-json';
import { AgentMessageSchema, AgentUsageSchema } from '../schemas';
import {
  AcceptInputAndAssignRunSchema,
  AcquireAgentRunSchema,
  CheckpointRunAssistantSchema,
  CommitRunTerminalSchema,
  RecordRunOperationSchema,
  RecoverAgentRunSchema,
  ReplaceCompactedRangeSchema,
  RequestRunInterruptSchema,
  SeedConversationInputSchema,
} from './store';

export const AgentStoreTransitionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('accept'), input: AcceptInputAndAssignRunSchema }).strict(),
  z.object({ type: z.literal('acquire'), input: AcquireAgentRunSchema }).strict(),
  z
    .object({ type: z.literal('checkpoint'), input: CheckpointRunAssistantSchema })
    .strict(),
  z.object({ type: z.literal('operation'), input: RecordRunOperationSchema }).strict(),
  z.object({ type: z.literal('interrupt'), input: RequestRunInterruptSchema }).strict(),
  z
    .object({
      type: z.literal('recover'),
      input: RecoverAgentRunSchema,
      assistant: AgentMessageSchema.optional(),
      usage: AgentUsageSchema.optional(),
    })
    .strict(),
  z.object({ type: z.literal('terminal'), input: CommitRunTerminalSchema }).strict(),
  z.object({ type: z.literal('compact'), input: ReplaceCompactedRangeSchema }).strict(),
  z.object({ type: z.literal('seed'), input: SeedConversationInputSchema }).strict(),
]);

export type AgentStoreTransition = z.infer<typeof AgentStoreTransitionSchema>;

export const AgentStoreCheckpointRecordSchema = z
  .object({
    type: z.literal('checkpoint'),
    input: z
      .object({
        conversationId: z.string().min(1),
        runId: z.string().min(1),
        expectedRevision: z.int().nonnegative(),
        ownerId: z.string().min(1),
        fencingToken: z.int().nonnegative().optional(),
        assistant: z
          .object({
            id: z.string().min(1),
            status: z.literal('streaming'),
            sha256: z
              .string()
              .regex(/^[a-f0-9]{64}$/)
              .optional(),
            sourceSha256: z
              .string()
              .regex(/^[a-f0-9]{64}$/)
              .optional(),
            parts: z.int().nonnegative(),
            bytes: z.int().nonnegative(),
          })
          .strict(),
        usage: AgentUsageSchema.optional(),
      })
      .strict(),
  })
  .strict()
  .refine(
    (value) =>
      Boolean(value.input.assistant.sha256) !==
      Boolean(value.input.assistant.sourceSha256),
  );

/** Persisted journal records: operations and compact hash-only checkpoint observations. */
export const AgentStoreTransitionRecordSchema = z.union([
  AgentStoreTransitionSchema,
  AgentStoreCheckpointRecordSchema,
]);
export type AgentStoreTransitionRecord = z.infer<typeof AgentStoreTransitionRecordSchema>;

export type AgentStoreEventDraft = Omit<AgentStoreEventEnvelope, 'seq'>;

export interface AgentStoreEventDecodeAccepted {
  outcome: 'accepted';
  event: AgentStoreEventEnvelope;
}

export interface AgentStoreEventDecodeIgnored {
  outcome: 'ignored';
  eventId: string;
  conversationId: string;
  seq: number;
  schemaVersion: number;
  kind: string;
}

export type AgentStoreEventDecodeResult =
  | AgentStoreEventDecodeAccepted
  | AgentStoreEventDecodeIgnored;

const CURRENT_EVENT_SCHEMA_VERSION = 1;

/**
 * Validate one event without silently widening the vocabulary.
 *
 * `ignorable` applies to an unknown kind or envelope version as a whole. It
 * never turns an extra field in a known envelope into accepted data.
 */
export function decodeAgentStoreEvent(value: unknown): AgentStoreEventDecodeResult {
  const envelope = AgentStoreEventEnvelopeSchema.parse(value);
  const knownVersion = envelope.schemaVersion === CURRENT_EVENT_SCHEMA_VERSION;
  const knownKind = AgentStoreEventKindSchema.safeParse(envelope.kind).success;
  if (knownVersion && knownKind) return { outcome: 'accepted', event: envelope };
  if (!envelope.ignorable) {
    throw new TypeError(
      `Unsupported agent store event at ${envelope.conversationId}:${envelope.seq} ` +
        `(${envelope.eventId}): schema ${envelope.schemaVersion}, kind ${envelope.kind}`,
    );
  }
  return {
    outcome: 'ignored',
    eventId: envelope.eventId,
    conversationId: envelope.conversationId,
    seq: envelope.seq,
    schemaVersion: envelope.schemaVersion,
    kind: envelope.kind,
  };
}

export function agentStoreEventDraft(input: AppendAgentStoreEvent): AgentStoreEventDraft {
  const parsed = AppendAgentStoreEventSchema.parse(input);
  return {
    schemaVersion: CURRENT_EVENT_SCHEMA_VERSION,
    eventId: randomUUID(),
    conversationId: parsed.conversationId,
    kind: parsed.kind,
    occurredAt: parsed.occurredAt ?? new Date().toISOString(),
    payload: parsed.payload,
    ...(parsed.ignorable && { ignorable: true }),
  };
}

/**
 * Stable UTF-8 JSON used by archives, digests and byte-for-byte round trips.
 * It is `canonicalJson` and answers to its one admissibility table — an
 * `undefined` member is omitted, while a cycle, an accessor or a value deeper
 * than 100 levels is refused with a `CanonicalJsonError`. Unlike the public
 * serializer it reads the value as `z.json()` does: model output can carry
 * `-0`, which is JSON-equal to `0` and hashes as `0`, and an own `__proto__`
 * member is dropped. The store
 * bounds the size of what it keeps where records are written, so the node and
 * byte limits here are the largest the serializer accepts.
 */
export function canonicalAgentJson(value: unknown): string {
  return canonicalZodJson(value, {
    maxNodes: Number.MAX_SAFE_INTEGER,
    maxBytes: Number.MAX_SAFE_INTEGER,
  });
}

export const AgentConversationArchiveSchema = z
  .object({
    format: z.literal('stitchkit.agent-conversation'),
    formatVersion: z.literal(1),
    conversationId: z.string().min(1),
    events: z.array(AgentStoreEventEnvelopeSchema),
    projections: z.array(z.json()).default([]),
    spills: z.array(z.json()).default([]),
  })
  .strict();

export type AgentConversationArchive = z.infer<typeof AgentConversationArchiveSchema>;

export function encodeAgentConversationArchive(
  archive: AgentConversationArchive,
): Uint8Array {
  const parsed = AgentConversationArchiveSchema.parse(archive);
  return new TextEncoder().encode(canonicalAgentJson(parsed));
}

export function decodeAgentConversationArchive(
  bytes: Uint8Array,
): AgentConversationArchive {
  const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  const archive = AgentConversationArchiveSchema.parse(value);
  let previous = 0;
  const ids = new Set<string>();
  for (const event of archive.events) {
    if (event.conversationId !== archive.conversationId) {
      throw new TypeError(
        'Conversation archive contains an event for another conversation',
      );
    }
    if (event.seq <= previous)
      throw new TypeError('Conversation archive event sequence is not increasing');
    if (ids.has(event.eventId))
      throw new TypeError('Conversation archive contains a duplicate event id');
    decodeAgentStoreEvent(event);
    previous = event.seq;
    ids.add(event.eventId);
  }
  return archive;
}
