import { z } from 'zod';

export const MAX_BACKGROUND_TASKS = 1024;

/** Token, tool-use and duration counters reported on Claude task progress/notification events. */
export const ClaudeTaskUsageSchema = z.strictObject({
  totalTokens: z.int().nonnegative(),
  toolUses: z.int().nonnegative(),
  durationMs: z.number().nonnegative(),
});

/** Inferred from {@link ClaudeTaskUsageSchema}. */
export type ClaudeTaskUsage = z.infer<typeof ClaudeTaskUsageSchema>;

const ClaudeBackgroundTaskEntrySchema = z.strictObject({
  taskId: z.string().min(1),
  runId: z.string().min(1).optional(),
  taskType: z.string().min(1),
  subagentType: z.string().min(1).optional(),
  description: z.string(),
  parentTaskId: z.string().min(1).optional(),
  ambient: z.boolean().optional(),
});

const ClaudeTaskUpdatedPatchSchema = z.strictObject({
  /** Known Claude SDK values: `'pending' | 'running' | 'completed' | 'failed' | 'killed' | 'paused'`. */
  status: z.string().min(1).optional(),
  description: z.string().optional(),
  endTime: z.number().nonnegative().optional(),
  totalPausedMs: z.number().nonnegative().optional(),
  error: z.string().optional(),
  isBackgrounded: z.boolean().optional(),
});

const ClaudeApiRetryNoResponseSchema = z.strictObject({
  waitedMs: z.number().nonnegative(),
  retryWaitMs: z.number().nonnegative(),
});

const ClaudeSubagentRetrySchema = z.strictObject({
  agentId: z.string().min(1),
  attempt: z.int().nonnegative(),
  maxRetries: z.int().nonnegative(),
  retryDelayMs: z.number().nonnegative(),
  errorStatus: z.int().nullable(),
  errorCategory: z.string().min(1),
});

const eventBase = {
  uuid: z.string().min(1).optional(),
  sessionId: z.string().min(1).optional(),
};

/**
 * Typed non-delta runtime events emitted by Claude Code and the Claude Agent SDK
 * (`task_*`, `background_tasks_changed`, `api_retry`, `elicitation_complete`, `bridge_state`,
 * `tool_progress`).
 * Delivered out-of-band via `onEvent` so high-frequency progress and post-turn background
 * notifications never flood `TurnReport.deltas` (512-delta cap).
 */
export const ClaudeRuntimeEventSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('task_started'),
    taskId: z.string().min(1),
    runId: z.string().min(1).optional(),
    toolUseId: z.string().min(1).optional(),
    description: z.string(),
    subagentType: z.string().min(1).optional(),
    isBackgrounded: z.boolean().optional(),
    spawnDepth: z.int().nonnegative().optional(),
    parentTaskId: z.string().min(1).optional(),
    taskType: z.string().min(1).optional(),
    workflowName: z.string().min(1).optional(),
    prompt: z.string().optional(),
    skipTranscript: z.boolean().optional(),
    ambient: z.boolean().optional(),
    ...eventBase,
  }),
  z.strictObject({
    type: z.literal('task_updated'),
    taskId: z.string().min(1),
    runId: z.string().min(1).optional(),
    patch: ClaudeTaskUpdatedPatchSchema,
    ...eventBase,
  }),
  z.strictObject({
    type: z.literal('task_progress'),
    taskId: z.string().min(1),
    runId: z.string().min(1).optional(),
    toolUseId: z.string().min(1).optional(),
    description: z.string(),
    subagentType: z.string().min(1).optional(),
    usage: ClaudeTaskUsageSchema.optional(),
    lastToolName: z.string().min(1).optional(),
    summary: z.string().optional(),
    ...eventBase,
  }),
  z.strictObject({
    type: z.literal('task_notification'),
    taskId: z.string().min(1),
    runId: z.string().min(1).optional(),
    toolUseId: z.string().min(1).optional(),
    /** Known Claude SDK values: `'completed' | 'failed' | 'stopped'`. */
    status: z.string().min(1),
    /** Known Claude SDK value: `'worker_restart'`. */
    reason: z.string().min(1).optional(),
    outputFile: z.string().optional(),
    summary: z.string(),
    usage: ClaudeTaskUsageSchema.optional(),
    skipTranscript: z.boolean().optional(),
    ambient: z.boolean().optional(),
    ...eventBase,
  }),
  z.strictObject({
    type: z.literal('background_tasks_changed'),
    tasks: z.array(ClaudeBackgroundTaskEntrySchema).max(MAX_BACKGROUND_TASKS),
    ...eventBase,
  }),
  z.strictObject({
    type: z.literal('api_retry'),
    attempt: z.int().nonnegative(),
    maxRetries: z.int().nonnegative(),
    retryDelayMs: z.number().nonnegative(),
    errorStatus: z.int().nullable(),
    error: z.string().min(1),
    noResponse: ClaudeApiRetryNoResponseSchema.optional(),
    ...eventBase,
  }),
  z.strictObject({
    type: z.literal('elicitation_complete'),
    mcpServerName: z.string().min(1),
    elicitationId: z.string().min(1),
    ...eventBase,
  }),
  z.strictObject({
    type: z.literal('bridge_state'),
    /**
     * The word of the CLI. A working bridge says `ready` and then `connected`, so neither is a break.
     */
    state: z.string().min(1),
    bridgeSessionId: z.string().min(1).optional(),
    bridgeEpoch: z.int().nonnegative().optional(),
    reason: z.string().min(1).optional(),
    error: z.string().min(1).optional(),
    ...eventBase,
  }),
  z.strictObject({
    type: z.literal('tool_progress'),
    toolUseId: z.string().min(1),
    toolName: z.string().min(1),
    parentToolUseId: z.string().nullable(),
    elapsedTimeSeconds: z.number().nonnegative(),
    taskId: z.string().min(1).optional(),
    heartbeat: z.boolean().optional(),
    subagentType: z.string().min(1).optional(),
    subagentRetry: ClaudeSubagentRetrySchema.optional(),
    ...eventBase,
  }),
]);

/** Typed non-delta runtime event inferred from {@link ClaudeRuntimeEventSchema}. */
export type ClaudeRuntimeEvent = z.infer<typeof ClaudeRuntimeEventSchema>;
