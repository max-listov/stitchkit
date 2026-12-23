import { z } from 'zod';
import { AgentRecordIdSchema } from '../../durability/events';
import {
  createBoundedSinkManager,
  type ObservabilityDrainBound,
} from '../../observability/bounded-sink';
import type { ObservabilitySinkStatus } from '../../observability/status';
import { childSpan, createTraceContext } from '../../observability/trace';
import {
  AgentModelCostDetailsSchema,
  AgentModelFinishReasonSchema,
  AgentStepTimingsSchema,
} from '../providers/models-driver-telemetry';
import {
  AgentProviderResponseSchema,
  AgentRunStateSchema,
  AgentTerminalReasonSchema,
  AgentTimestampSchema,
  AgentUsageSchema,
} from '../schemas';
import {
  AgentStepSpendPhaseSchema,
  AgentStepSpendProviderSchema,
} from './run-step-spend';

/**
 * Identity every run event carries, whatever kind it is.
 */
const AgentRunEventBaseSchema = z.object({
  schemaVersion: z.literal(1),
  eventId: AgentRecordIdSchema,
  conversationId: AgentRecordIdSchema,
  runId: AgentRecordIdSchema,
  traceId: z.string().min(1),
  spanId: z.string().min(1),
  parentSpanId: z.string().min(1).optional(),
  state: AgentRunStateSchema,
  modelId: z.string().min(1).optional(),
  durationMs: z.number().nonnegative().optional(),
  emittedAt: AgentTimestampSchema,
});

export const AgentRunStartedEventSchema = AgentRunEventBaseSchema.extend({
  type: z.literal('run-started'),
  /** How long the run waited before this executor picked it up. */
  queueWaitMs: z.number().nonnegative().optional(),
});

export const AgentStepFinishedEventSchema = AgentRunEventBaseSchema.extend({
  type: z.literal('step-finished'),
  /** The model step this spend belongs to; a compaction carries the step it prepared. */
  step: z.int().nonnegative(),
  /** Which try produced this spend, counted from one: `2` is the first retry. */
  attempt: z.int().nonnegative(),
  /**
   * What was billed. `step` and `abandoned-attempt` are provider answers and always carry
   * `modelId`, `provider` and `response`; `compaction` is the application's own callback
   * and carries none. Count model steps by `phase === 'step'`.
   */
  phase: AgentStepSpendPhaseSchema,
  provider: AgentStepSpendProviderSchema.optional(),
  finishReason: AgentModelFinishReasonSchema.optional(),
  rawFinishReason: z.string().min(1).optional(),
  toolCallCount: z.int().nonnegative().optional(),
  costDetails: AgentModelCostDetailsSchema.optional(),
  timings: AgentStepTimingsSchema.optional(),
  ttftMs: z.number().nonnegative().optional(),
  /** What this one step reported — the provider's own figure, per step. */
  usage: AgentUsageSchema,
  response: AgentProviderResponseSchema.optional(),
  /**
   * Diagnostic summary when `onStepSpend` threw or timed out. `reportFailed` says that
   * `onStepSpendError` threw or timed out as well, so this event is the only report there
   * is. The raw `cause` and `reportError` require `includeInternalCause`.
   */
  spendHookError: z
    .strictObject({
      code: z.enum(['hook_error', 'hook_timeout']),
      cause: z.unknown().optional(),
      reportFailed: z.literal(true).optional(),
      reportError: z.unknown().optional(),
    })
    .optional(),
}).check((ctx) => {
  const event = ctx.value;
  const answered = event.phase !== 'compaction';
  for (const field of ['modelId', 'provider', 'response'] as const) {
    if ((event[field] !== undefined) === answered) continue;
    ctx.issues.push({
      code: 'custom',
      input: event[field],
      path: [field],
      message: answered
        ? `A ${event.phase} spend names its ${field}`
        : `A compaction has no ${field}`,
    });
  }
});

export const AgentRunTerminalEventSchema = AgentRunEventBaseSchema.extend({
  type: z.literal('run-terminal'),
  terminalReason: AgentTerminalReasonSchema,
  ttftMs: z.number().nonnegative().optional(),
  internalCause: z.unknown().optional(),
  /**
   * What the run cost. **Required**, and that is the point of the union.
   *
   * "A terminal event always carries `usage`" was a promise the flat schema
   * could not express — `usage` had to stay optional because `run-started` has
   * none — so the guarantee lived in prose and the published migration snippet
   * for it did not typecheck. Split by kind, the invariant is held by the type
   * instead of documented beside it. What is unknown says `unavailable`; it is
   * never absent.
   */
  usage: AgentUsageSchema,
});

/**
 * One operator event, discriminated by what kind of thing happened.
 *
 * The fields were flat and every one of them optional, so nothing could say
 * that a step always has a step number, that only a terminal has a terminal
 * reason, or that a terminal always states what it spent.
 */
export const AgentRunEventSchema = z.discriminatedUnion('type', [
  AgentRunStartedEventSchema,
  AgentStepFinishedEventSchema,
  AgentRunTerminalEventSchema,
]);

export type AgentRunStartedEvent = z.infer<typeof AgentRunStartedEventSchema>;
export type AgentStepFinishedEvent = z.infer<typeof AgentStepFinishedEventSchema>;
export type AgentRunTerminalEvent = z.infer<typeof AgentRunTerminalEventSchema>;
export type AgentRunEvent = z.infer<typeof AgentRunEventSchema>;

export interface AgentRunSinkError {
  error: unknown;
  event?: AgentRunEvent;
}

export interface AgentRunSinkDrop {
  reason: 'capacity' | 'closed';
  event: AgentRunEvent;
  pending: number;
}

export interface AgentRunSinkConfig {
  write(event: AgentRunEvent): void | Promise<void>;
  filter?(event: AgentRunEvent): boolean;
  maxPending?: number;
  /** Raw internal causes are excluded unless an operator-only sink opts in. */
  includeInternalCause?: boolean;
  deduplicate?: boolean;
  onSinkError?(failure: AgentRunSinkError): void | Promise<void>;
  onDrop?(drop: AgentRunSinkDrop): void | Promise<void>;
}

export interface AgentObservability {
  rootTrace(parent?: { traceId: string; spanId: string }): {
    traceId: string;
    spanId: string;
    parentSpanId?: string;
  };
  emit(event: AgentRunEvent): void;
  /** Whether the generation admitted before this call settled inside the bound. */
  flush(bound?: ObservabilityDrainBound): Promise<boolean>;
  getStatus(): ObservabilitySinkStatus;
  /**
   * Stop admission and drain. Bounded the same way as every other drain here:
   * without a bound it waits however long the sink takes, which is what used to
   * consume an entire application shutdown budget when a write never settled.
   */
  close(bound?: ObservabilityDrainBound): Promise<ObservabilitySinkStatus>;
}

export function createAgentObservability(config: AgentRunSinkConfig): AgentObservability {
  const manager = createBoundedSinkManager<AgentRunEvent>({
    write: config.write,
    ...(config.filter && { filter: config.filter }),
    ...(config.maxPending !== undefined && { maxPending: config.maxPending }),
    ...(config.onSinkError && { onSinkError: config.onSinkError }),
    ...(config.onDrop && { onDrop: config.onDrop }),
  });
  // Deduplication is on by default and a runtime can execute indefinitely, so
  // the memory of what was already emitted has to forget. A ring keeps the
  // window a fixed size: an event id repeated within it is dropped, and one
  // repeated after the runtime has moved on by this many events is not — which
  // is the honest trade, because a duplicate that far apart is a real re-emit.
  // A real ring: a fixed slot array and a cursor. `shift()` on a
  // ten-thousand-element array is O(window) and runs on every event once the
  // window is full — bounded memory, but a cost that grows with the window on
  // the hot path. Overwriting one slot is O(1) whatever the window is.
  const DEDUPLICATION_WINDOW = 10_000;
  const emitted = new Set<string>();
  const ring: Array<string | undefined> = new Array(DEDUPLICATION_WINDOW).fill(undefined);
  let cursor = 0;
  const remember = (eventId: string): void => {
    emitted.add(eventId);
    const evicted = ring[cursor];
    ring[cursor] = eventId;
    cursor = (cursor + 1) % DEDUPLICATION_WINDOW;
    if (evicted !== undefined) emitted.delete(evicted);
  };
  return {
    rootTrace(parent) {
      const trace = parent ? childSpan(parent) : createTraceContext();
      return trace;
    },
    emit(rawEvent) {
      const parsed = AgentRunEventSchema.parse(rawEvent);
      if ((config.deduplicate ?? true) && emitted.has(parsed.eventId)) return;
      remember(parsed.eventId);
      manager.submit(() => {
        if (config.includeInternalCause) return parsed;
        if (parsed.type === 'run-terminal') {
          return AgentRunTerminalEventSchema.omit({ internalCause: true }).parse(parsed);
        }
        if (parsed.type === 'step-finished' && parsed.spendHookError !== undefined) {
          return AgentStepFinishedEventSchema.parse({
            ...parsed,
            spendHookError: {
              code: parsed.spendHookError.code,
              ...(parsed.spendHookError.reportFailed && { reportFailed: true }),
            },
          });
        }
        return parsed;
      });
    },
    flush: (bound) => manager.flush(bound),
    getStatus: () => manager.getStatus(),
    close: (bound) => manager.close(bound),
  };
}
