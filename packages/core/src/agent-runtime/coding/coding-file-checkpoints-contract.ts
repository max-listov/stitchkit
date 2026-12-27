import { z } from 'zod';
import type {
  AgentCodingToolPathAuthorization,
  AgentCodingWriteHooks,
} from './coding-tool-contract';

/** Exact scope covered by file checkpoints; shell commands are explicitly excluded. */
export const AGENT_FILE_CHECKPOINT_COVERAGE = 'write_file/edit_file' as const;

/** Human-readable disclosure attached to every preview and revert receipt. */
export const AGENT_FILE_CHECKPOINT_COVERAGE_NOTICE =
  'Covers only file edits recorded through write_file and edit_file; changes made by shell commands or external processes are not tracked or reverted.';

export const AgentFileCheckpointIdentitySchema = z
  .object({
    conversationId: z.string().min(1),
    runId: z.string().min(1),
  })
  .strict();

export type AgentFileCheckpointIdentity = z.infer<
  typeof AgentFileCheckpointIdentitySchema
>;

export const AgentFileCheckpointImageSchema = z
  .object({
    bytes: z.string(),
    mode: z.int().nonnegative(),
  })
  .strict()
  .nullable();

export type AgentFileCheckpointImage = z.infer<typeof AgentFileCheckpointImageSchema>;

export const AgentFileCheckpointWriteSchema = z
  .object({
    id: z.string().min(1),
    conversationId: z.string().min(1),
    runId: z.string().min(1),
    root: z.string().min(1),
    path: z.string().min(1),
    before: AgentFileCheckpointImageSchema,
    after: AgentFileCheckpointImageSchema,
    tracked: z.boolean(),
    state: z.enum(['pending', 'done']),
  })
  .strict();

export type AgentFileCheckpointWrite = z.infer<typeof AgentFileCheckpointWriteSchema>;

export const AgentFileCheckpointConflictCodeSchema = z.enum([
  'modified_after_agent',
  'staged',
  'preexisting_untracked',
  'discontinuity',
]);

export type AgentFileCheckpointConflictCode = z.infer<
  typeof AgentFileCheckpointConflictCodeSchema
>;

export const AgentFileCheckpointConflictSchema = z
  .object({
    code: AgentFileCheckpointConflictCodeSchema,
    path: z.string().min(1),
    message: z.string().min(1),
  })
  .strict();

export type AgentFileCheckpointConflict = z.infer<
  typeof AgentFileCheckpointConflictSchema
>;

export const AgentFileCheckpointFilePreviewSchema = z
  .object({
    path: z.string().min(1),
    before: z.string().nullable(),
    after: z.string().nullable(),
    beforeMode: z.int().nonnegative().nullable(),
    afterMode: z.int().nonnegative().nullable(),
    conflict: AgentFileCheckpointConflictSchema.nullable(),
  })
  .strict();

export type AgentFileCheckpointFilePreview = z.infer<
  typeof AgentFileCheckpointFilePreviewSchema
>;

export const AgentFileCheckpointPreviewSchema = z
  .object({
    conversationId: z.string().min(1),
    runId: z.string().min(1),
    revision: z.string().min(1),
    coverage: z.literal(AGENT_FILE_CHECKPOINT_COVERAGE),
    coverageNote: z.string().min(1),
    files: z.array(AgentFileCheckpointFilePreviewSchema),
  })
  .strict();

export type AgentFileCheckpointPreview = z.infer<typeof AgentFileCheckpointPreviewSchema>;

export const AgentFileCheckpointRevertSchema = z
  .object({
    conversationId: z.string().min(1),
    runId: z.string().min(1),
    revision: z.string().min(1),
    requestKey: z.string().min(1),
  })
  .strict();

export type AgentFileCheckpointRevert = z.infer<typeof AgentFileCheckpointRevertSchema>;

export const AgentFileCheckpointReceiptSchema = z
  .object({
    conversationId: z.string().min(1),
    runId: z.string().min(1),
    requestKey: z.string().min(1),
    revision: z.string().min(1),
    appliedAt: z.string().min(1),
    coverage: z.literal(AGENT_FILE_CHECKPOINT_COVERAGE),
    coverageNote: z.string().min(1),
    restored: z.array(z.string().min(1)),
    recoveryDirectory: z.string().min(1),
  })
  .strict();

export type AgentFileCheckpointReceipt = z.infer<typeof AgentFileCheckpointReceiptSchema>;

export const AgentFileCheckpointRevertJournalSchema = z
  .object({
    requestKey: z.string().min(1),
    fingerprint: z.string().min(1),
    paths: z.array(
      z
        .object({
          path: z.string().min(1),
          held: z.string().min(1),
          applied: z.boolean(),
        })
        .strict(),
    ),
    receipt: AgentFileCheckpointReceiptSchema.nullable(),
  })
  .strict();

export type AgentFileCheckpointRevertJournal = z.infer<
  typeof AgentFileCheckpointRevertJournalSchema
>;

export const AgentFileCheckpointLimitsSchema = z
  .object({
    maxWritesPerRun: z.int().positive(),
    maxFileBytes: z.int().positive(),
    maxRunBytes: z.int().positive(),
  })
  .strict();

export type AgentFileCheckpointLimits = z.infer<typeof AgentFileCheckpointLimitsSchema>;

export type AgentFileCheckpointPhase = 'prepared' | 'withdrawn' | 'published' | 'applied';

export type AgentFileCheckpointErrorCode =
  | 'CLOSING'
  | 'BUDGET_EXCEEDED'
  | 'UNSUPPORTED_FILE'
  | 'PATH_REFUSED'
  | 'STALE_PREVIEW'
  | 'CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'NOTHING_TO_REVERT'
  | 'INDEX_BUSY'
  | 'INCOMPLETE_WRITE';

/** Typed refusal from file checkpoint recording, preview, or revert. */
export class AgentFileCheckpointError extends Error {
  readonly code: AgentFileCheckpointErrorCode;
  readonly paths: readonly string[];

  constructor(
    code: AgentFileCheckpointErrorCode,
    message: string,
    options?: { paths?: readonly string[]; cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'AgentFileCheckpointError';
    this.code = code;
    this.paths = options?.paths ?? [];
  }
}

/**
 * Durable storage contract owned by the application.
 *
 * Applications plug their own SQLite, Postgres, or file store here so checkpoint
 * records live beside the rest of the agent's durable state.
 */
export interface AgentFileCheckpointStore {
  listWrites(
    identity: AgentFileCheckpointIdentity,
  ): readonly AgentFileCheckpointWrite[] | Promise<readonly AgentFileCheckpointWrite[]>;
  putWrite(write: AgentFileCheckpointWrite): void | Promise<void>;
  getRevert(
    requestKey: string,
  ):
    | AgentFileCheckpointRevertJournal
    | undefined
    | Promise<AgentFileCheckpointRevertJournal | undefined>;
  putRevert(journal: AgentFileCheckpointRevertJournal): void | Promise<void>;
  close?(): void | Promise<void>;
}

export interface AgentFileCheckpointsConfig {
  store: AgentFileCheckpointStore;
  /** Directory outside the workspace where displaced agent files are retained on revert. */
  recoveryRoot: string;
  /** Optional path policy matching `AgentCodingToolConfig.authorizePath`. */
  authorizePath?(input: AgentCodingToolPathAuthorization): boolean | Promise<boolean>;
  limits?: Partial<AgentFileCheckpointLimits>;
  /** Optional lifecycle hook invoked at each crash-recovery boundary during revert. */
  observe?(phase: AgentFileCheckpointPhase, path: string): void | Promise<void>;
}

export interface AgentFileCheckpointWriter {
  write(
    path: string,
    next: string | Uint8Array,
    action: () => Promise<void>,
  ): Promise<void>;
  recordDeletion(path: string, action: () => Promise<void>): Promise<void>;
}

export interface AgentFileCheckpoints {
  writer(identity: AgentFileCheckpointIdentity, root: string): AgentFileCheckpointWriter;
  writeHooks(identity: AgentFileCheckpointIdentity, root: string): AgentCodingWriteHooks;
  preview(identity: AgentFileCheckpointIdentity): Promise<AgentFileCheckpointPreview>;
  revert(request: AgentFileCheckpointRevert): Promise<AgentFileCheckpointReceipt>;
  close(): Promise<void>;
}

const DEFAULT_CHECKPOINT_LIMITS: AgentFileCheckpointLimits = {
  maxWritesPerRun: 100,
  maxFileBytes: 2_000_000,
  maxRunBytes: 50_000_000,
};

export function resolveFileCheckpointLimits(
  input: Partial<AgentFileCheckpointLimits> | undefined,
): AgentFileCheckpointLimits {
  return AgentFileCheckpointLimitsSchema.parse({
    ...DEFAULT_CHECKPOINT_LIMITS,
    ...input,
  });
}

/** In-memory `AgentFileCheckpointStore` for tests and ephemeral runs. */
export function createMemoryFileCheckpointStore(): AgentFileCheckpointStore {
  const writes = new Map<string, AgentFileCheckpointWrite[]>();
  const reverts = new Map<string, AgentFileCheckpointRevertJournal>();
  const keyOf = (identity: AgentFileCheckpointIdentity) =>
    `${identity.conversationId}\0${identity.runId}`;

  return {
    listWrites(identity) {
      return [...(writes.get(keyOf(identity)) ?? [])];
    },
    putWrite(write) {
      const parsed = AgentFileCheckpointWriteSchema.parse(write);
      const key = keyOf(parsed);
      const list = writes.get(key) ?? [];
      const index = list.findIndex((entry) => entry.id === parsed.id);
      if (index >= 0) list[index] = parsed;
      else list.push(parsed);
      writes.set(key, list);
    },
    getRevert(requestKey) {
      const journal = reverts.get(requestKey);
      return journal ? AgentFileCheckpointRevertJournalSchema.parse(journal) : undefined;
    },
    putRevert(journal) {
      const parsed = AgentFileCheckpointRevertJournalSchema.parse(journal);
      reverts.set(parsed.requestKey, parsed);
    },
  };
}
