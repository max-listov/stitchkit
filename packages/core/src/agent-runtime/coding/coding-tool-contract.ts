import { z } from 'zod';
import type { ToolTransport } from '../../contract/define';
import { assertPositiveSafeInteger } from '../../internal/positive-integer';
import type { AgentProcessSandbox, AgentSandboxRestriction } from '../sandbox/sandbox';
import { AgentCodingSearchLimitsSchema } from './coding-search-limits';

export const AgentCodingToolLimitsSchema = z
  .object({
    maxPathBytes: z.int().positive(),
    maxReadBytes: z.int().positive(),
    maxWriteBytes: z.int().positive(),
    maxShellArguments: z.int().positive(),
    maxShellArgumentBytes: z.int().positive(),
    maxShellOutputBytes: z.int().positive(),
    maxArtifactBytes: z.int().positive(),
    maxListEntries: z.int().positive(),
    ...AgentCodingSearchLimitsSchema.shape,
    // Native command budgets: the process group's deadline steps through scheduleAt.
    shellTimeoutMs: z.int().positive(),
    shellTerminationGraceMs: z.int().positive(),
  })
  .strict();

export const AgentCodingToolAuthorizationSchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('read'), path: z.string().min(1) }).strict(),
  z
    .object({
      operation: z.literal('write'),
      path: z.string().min(1),
      bytes: z.int().nonnegative(),
      overwrite: z.boolean(),
      /** Workspace-relative directories this write would create, outermost first. */
      createsDirectories: z.array(z.string().min(1)),
    })
    .strict(),
  z
    .object({
      operation: z.literal('search'),
      query: z.string().min(1),
      mode: z.enum(['path', 'content']),
    })
    .strict(),
  z
    .object({
      operation: z.literal('edit'),
      path: z.string().min(1),
      baseSha256: z.string().length(64),
      resultSha256: z.string().length(64),
      resultBytes: z.int().nonnegative(),
      replacements: z.int().positive(),
      dryRun: z.boolean(),
    })
    .strict(),
  z.object({ operation: z.literal('list'), path: z.string().min(1) }).strict(),
  z
    .object({
      operation: z.literal('glob'),
      pattern: z.string().min(1),
      path: z.string().min(1),
    })
    .strict(),
  z
    .object({
      operation: z.literal('artifact-read'),
      reference: z.string().min(1),
      offset: z.int().nonnegative(),
      maxBytes: z.int().positive(),
    })
    .strict(),
  z
    .object({
      operation: z.literal('artifact-search'),
      reference: z.string().min(1),
      query: z.string().min(1),
      maxMatches: z.int().positive(),
    })
    .strict(),
  z
    .object({
      operation: z.literal('shell'),
      executable: z.string().min(1),
      args: z.array(z.string()),
      cwd: z.string().min(1),
    })
    .strict(),
]);

export type AgentCodingToolLimits = z.infer<typeof AgentCodingToolLimitsSchema>;
export type AgentCodingToolAuthorization = z.infer<
  typeof AgentCodingToolAuthorizationSchema
>;

export const AgentCodingToolPathAuthorizationSchema = z
  .object({ path: z.string().min(1) })
  .strict();

export type AgentCodingToolPathAuthorization = z.infer<
  typeof AgentCodingToolPathAuthorizationSchema
>;

/**
 * One entry the host's path policy refused while listing or searching.
 *
 * Only the workspace-relative path and kind travel — never content — so a
 * caller can tell "the host will not let me see this" from "this is not here".
 * The absence of this fact is what made a denied `.env` indistinguishable from
 * a file that does not exist.
 */
export const CodingDeniedEntrySchema = z
  .object({
    path: z.string().min(1),
    kind: z.enum(['file', 'directory', 'symlink', 'other']),
  })
  .strict();

export type CodingDeniedEntry = z.infer<typeof CodingDeniedEntrySchema>;

export interface AgentCodingWriteContext {
  /** Tool that triggered the write: `'write_file'` or `'edit_file'`. */
  operation: 'write_file' | 'edit_file';
  /** Canonical workspace root path. */
  root: string;
  /** Workspace-relative path (`/`-separated). */
  path: string;
  /** Canonical absolute path of the target file inside `root`. */
  absolutePath: string;
  /** Exact UTF-8 text being written. */
  content: string;
  /** Byte length of `content`. */
  bytes: number;
  /** Permission bits preserved for an existing file, or `undefined` for a new file. */
  mode?: number;
  /** Abort signal from the tool call, when supplied. */
  signal?: AbortSignal;
}

export interface AgentCodingWriteFeedback {
  /** Optional diagnostic or notice text surfaced back to the model in the tool output. */
  diagnostics?: string;
}

export interface AgentCodingWriteHooks {
  /**
   * Runs under the path lock immediately before the bytes are written.
   * Throwing aborts the write before the file changes.
   */
  beforeWrite?(context: AgentCodingWriteContext): void | Promise<void>;
  /**
   * Runs under the path lock after the bytes are written.
   * May acknowledge a checkpoint and/or return `diagnostics` to include in the tool output.
   */
  afterWrite?(
    context: AgentCodingWriteContext,
  ): AgentCodingWriteFeedback | undefined | Promise<AgentCodingWriteFeedback | undefined>;
}

export interface AgentCodingToolConfig {
  root: string;
  authorize(input: AgentCodingToolAuthorization): boolean | Promise<boolean>;
  /**
   * One operation-independent admission policy for workspace paths.
   *
   * A denied path is refused by direct file tools and omitted from discovery.
   * The callback runs before a file is opened or its content is read.
   */
  authorizePath?(input: AgentCodingToolPathAuthorization): boolean | Promise<boolean>;
  /**
   * Optional lifecycle hooks around `write_file` and `edit_file` mutations.
   * Each hook runs under the tool's per-path lock.
   */
  writeHooks?: AgentCodingWriteHooks | readonly AgentCodingWriteHooks[];
  executables?: Readonly<Record<string, string>>;
  environment?: Readonly<Record<string, string>>;
  artifacts?: AgentCodingArtifactStore;
  sandbox?: {
    adapter: AgentProcessSandbox;
    required: readonly AgentSandboxRestriction[];
  };
  search?: {
    /** Directory basenames omitted from workspace search at every depth. */
    excludeDirectories?: readonly string[];
  };
  limits?: Partial<AgentCodingToolLimits>;
}

export interface AgentCodingArtifactStore {
  /** Original admission checked before artifact bytes are read. */
  authorization?(
    reference: string,
  ):
    | AgentCodingToolAuthorization
    | undefined
    | Promise<AgentCodingToolAuthorization | undefined>;
  write(input: {
    mediaType: string;
    data: Uint8Array;
    authorization?: AgentCodingToolAuthorization;
    /** The provider's id of the tool call whose output this is, when an agent made the call. */
    toolCallId?: string;
  }): { reference: string } | Promise<{ reference: string }>;
  read(input: { reference: string; offset: number; maxBytes: number }):
    | {
        data: Uint8Array;
        totalBytes?: number;
        authorization?: AgentCodingToolAuthorization;
      }
    | Promise<{
        data: Uint8Array;
        totalBytes?: number;
        authorization?: AgentCodingToolAuthorization;
      }>;
  search?(input: {
    reference: string;
    query: string;
    maxMatches: number;
  }):
    | readonly { line: number; text: string }[]
    | Promise<readonly { line: number; text: string }[]>;
}

export interface AgentCodingToolDefinition {
  name: string;
  description: string;
  identity: {
    serviceName: string;
    action: string;
    method: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  };
  input: z.ZodObject;
  output: z.ZodType;
  expose?: readonly ToolTransport[];
  handler(context: {
    params: undefined;
    input: unknown;
    signal?: AbortSignal;
    [key: string]: unknown;
  }): unknown | Promise<unknown>;
}

export const FileReadInputSchema = z
  .object({
    path: z.string().min(1),
    offset: z.int().nonnegative().default(0),
    maxBytes: z.int().positive().optional(),
  })
  .strict();

export const FileReadOutputSchema = z
  .object({
    path: z.string().min(1),
    text: z.string(),
    bytes: z.int().nonnegative(),
    sha256: z.string().length(64),
    truncated: z.boolean(),
    nextOffset: z.int().nonnegative().optional(),
  })
  .strict();

export const FileWriteInputSchema = z
  .object({
    path: z.string().min(1),
    content: z.string(),
    overwrite: z.boolean().default(false),
  })
  .strict();

export const FileWriteOutputSchema = z
  .object({
    path: z.string().min(1),
    bytes: z.int().nonnegative(),
    /**
     * Directories this write created, outermost first.
     *
     * Creating them silently trades one failure for another: a typo stops being
     * an error and becomes a successful write into a tree nobody meant to make.
     * Naming what appeared is the only signal by which a model catches its own
     * `packags/` — cheap, and it keeps the model's picture of the disk true.
     */
    createdDirectories: z.array(z.string().min(1)),
    /** Optional post-write feedback returned by configured `writeHooks` (e.g. compiler diagnostics). */
    diagnostics: z.string().optional(),
  })
  .strict();

export function createShellInputSchema(executableNames: readonly string[]) {
  if (executableNames.length === 0) {
    throw new Error('A command tool requires at least one executable alias');
  }
  return z
    .object({
      executable: z.enum(executableNames),
      args: z.array(z.string()).default([]),
      cwd: z.string().min(1).default('.'),
    })
    .strict();
}

export const ShellInputSchema = z
  .object({
    executable: z.string().min(1),
    args: z.array(z.string()).default([]),
    cwd: z.string().min(1).default('.'),
  })
  .strict();

export const ShellOutputSchema = z
  .object({
    executable: z.string().min(1),
    exitCode: z.int().nullable(),
    signal: z.string().nullable(),
    stdout: z.string(),
    stderr: z.string(),
    outcome: z.enum(['exited', 'timeout', 'output-limit', 'cancelled']),
    artifact: z
      .object({
        reference: z.string().min(1),
        bytes: z.int().nonnegative(),
        truncated: z.boolean(),
        headBytes: z.int().nonnegative(),
        tailBytes: z.int().nonnegative(),
        omittedBytes: z.int().nonnegative(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const ArtifactReadInputSchema = z
  .object({
    reference: z.string().min(1),
    offset: z.int().nonnegative().optional(),
    maxBytes: z.int().positive().optional(),
  })
  .strict();

export const ArtifactReadOutputSchema = z
  .object({
    reference: z.string().min(1),
    offset: z.int().nonnegative(),
    text: z.string(),
    bytes: z.int().nonnegative(),
    totalBytes: z.int().nonnegative().optional(),
  })
  .strict();

export const ArtifactSearchInputSchema = z
  .object({
    reference: z.string().min(1),
    query: z.string().min(1),
    maxMatches: z.int().positive().optional(),
  })
  .strict();

export function createArtifactSearchInputSchema(maxSearchResults: number) {
  assertPositiveSafeInteger('maxSearchResults', maxSearchResults);
  return ArtifactSearchInputSchema.extend({
    maxMatches: z
      .int()
      .positive()
      .max(maxSearchResults)
      .default(Math.min(20, maxSearchResults)),
  });
}

export const ArtifactSearchOutputSchema = z
  .object({
    reference: z.string().min(1),
    matches: z.array(z.object({ line: z.int().positive(), text: z.string() }).strict()),
  })
  .strict();

const DEFAULT_LIMITS: AgentCodingToolLimits = {
  maxPathBytes: 4_096,
  maxReadBytes: 262_144,
  maxWriteBytes: 262_144,
  maxShellArguments: 128,
  maxShellArgumentBytes: 65_536,
  maxShellOutputBytes: 262_144,
  maxArtifactBytes: 4_194_304,
  maxListEntries: 500,
  maxSearchResults: 100,
  maxSearchFiles: 10_000,
  maxSearchDepth: 32,
  maxSearchDirectories: 1_000,
  maxSearchEntries: 20_000,
  maxSearchBytes: 16_777_216,
  maxSearchOutputBytes: 65_536,
  searchTimeoutMs: 5_000,
  shellTimeoutMs: 30_000,
  shellTerminationGraceMs: 250,
};

export function resolveCodingToolLimits(
  input: Partial<AgentCodingToolLimits> | undefined,
): AgentCodingToolLimits {
  return AgentCodingToolLimitsSchema.parse({ ...DEFAULT_LIMITS, ...input });
}
