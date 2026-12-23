import { z } from 'zod';

// The canonical event log's vocabulary: the id every record carries, the
// envelope every ledger record has, what an append carries and how a page is
// read.
//
// It lives beside the durability engine rather than inside `agent-runtime`
// because it is what the engine's two-method ledger speaks: an application that
// backs `createLocalStepDurability` with its own database implements these
// shapes and never imports the agent runtime. The agent store is one ledger
// that speaks them — the kinds below are its vocabulary, and the durability
// kinds are three of them. → ADR 0187, ADR 0197.

/**
 * A record id: any non-empty text except NUL.
 *
 * Postgres cannot store `\0` in `text` (`22021`); refusing it here makes
 * SQLite, the memory store and Postgres answer the same, so an archive moves
 * between stores whole.
 */
export const AgentRecordIdSchema = z
  .string()
  .min(1)
  .refine((value) => !value.includes('\0'), 'A record id cannot contain NUL');

export const AgentStoreEventKindSchema = z.enum([
  'runtime/baseline',
  'runtime/branched',
  'runtime/branch-observation',
  'runtime/transition',
  'invocation/started',
  'invocation/finished',
  'provider/payload',
  'provider/request',
  'provider/response',
  'provider/message',
  'state/set',
  'spill/created',
  'spill/deleted',
  'schedule/set',
  'schedule/fired',
  'schedule/cancelled',
  'schedule/late',
  'schedule/failed',
  'child/spawned',
  'child/state',
  'retry/scheduled',
  'retry/started',
  'sandbox/probed',
  'approval/response-rejected',
  'input/response-rejected',
  'durability/step',
  'durability/park',
  'durability/event',
  'durability/effect',
]);

export type AgentStoreEventKind = z.infer<typeof AgentStoreEventKindSchema>;

export const AgentStoreEventEnvelopeSchema = z
  .object({
    schemaVersion: z.int().positive(),
    eventId: AgentRecordIdSchema,
    conversationId: AgentRecordIdSchema,
    seq: z.int().positive(),
    kind: z.string().min(1),
    occurredAt: z.iso.datetime({ offset: true }),
    payload: z.json(),
    ignorable: z.literal(true).optional(),
  })
  .strict();

export type AgentStoreEventEnvelope = z.infer<typeof AgentStoreEventEnvelopeSchema>;

export const AppendAgentStoreEventSchema = z
  .object({
    conversationId: AgentRecordIdSchema,
    kind: AgentStoreEventKindSchema,
    occurredAt: z.iso.datetime({ offset: true }).optional(),
    payload: z.json(),
    ignorable: z.literal(true).optional(),
  })
  .strict();

export type AppendAgentStoreEvent = z.infer<typeof AppendAgentStoreEventSchema>;

export const ReadAgentStoreEventsSchema = z
  .object({
    conversationId: AgentRecordIdSchema,
    fromSeq: z.int().positive().optional(),
    toSeq: z.int().positive().optional(),
    limit: z.int().positive().max(10_000).default(1_000),
  })
  .strict()
  .refine(
    (input) =>
      input.fromSeq === undefined ||
      input.toSeq === undefined ||
      input.fromSeq <= input.toSeq,
    { message: 'fromSeq must not exceed toSeq' },
  );

export type ReadAgentStoreEvents = z.infer<typeof ReadAgentStoreEventsSchema>;

export const AgentStoreEventPageSchema = z
  .object({
    items: z.array(AgentStoreEventEnvelopeSchema),
    nextSeq: z.int().positive().optional(),
  })
  .strict();

export type AgentStoreEventPage = z.infer<typeof AgentStoreEventPageSchema>;
