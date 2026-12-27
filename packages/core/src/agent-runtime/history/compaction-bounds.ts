import type { ZodType, z } from 'zod';
import {
  assertNonNegativeSafeInteger,
  assertPositiveSafeInteger,
} from '../../internal/positive-integer';
import { isRecord } from '../../internal/typed';
import { parseOptionalAgentUsage } from '../runtime-internals';
import type { AgentMessage, AgentUsage } from '../schemas';

const DEFAULT_TOOL_RESULT_MAX_CHARS = 4_000;
const DEFAULT_TOOL_RESULT_PREVIEW_CHARS = 1_500;
const SUMMARY_ENVELOPE_KEYS = new Set([
  'summary',
  'usage',
  'finishReason',
  'responseId',
  'modelId',
]);

/**
 * Thrown when the summarization model stops before completing the summary
 * (`finishReason !== 'stop'`). The store is left untouched; any reported spend
 * from the incomplete call is still delivered to `onUsage` and attached here.
 */
export class AgentCompactionIncompleteError extends Error {
  readonly name = 'AgentCompactionIncompleteError';
  readonly finishReason: string;
  readonly usage?: AgentUsage;

  constructor(finishReason: string, usage?: AgentUsage) {
    super(`Compaction summary did not finish (${finishReason})`, {
      cause: { finishReason },
    });
    this.finishReason = finishReason;
    if (usage !== undefined) this.usage = usage;
  }
}

export interface BoundCompactionToolResultsOptions {
  /** Maximum serialized character length of a `tool-result` output kept verbatim. Default `4_000`. */
  maxChars?: number;
  /** Leading characters kept in `preview` when an output exceeds `maxChars`. Default `1_500`. */
  previewChars?: number;
}

/**
 * Replace oversized `tool-result` outputs with a disclosed omission preview so
 * summarization prompts never silently drop tool facts or overflow the
 * summarizer's context window. Input messages are never mutated.
 */
export function boundCompactionToolResults(
  messages: readonly AgentMessage[],
  options?: BoundCompactionToolResultsOptions,
): AgentMessage[] {
  const maxChars = options?.maxChars ?? DEFAULT_TOOL_RESULT_MAX_CHARS;
  const previewChars = options?.previewChars ?? DEFAULT_TOOL_RESULT_PREVIEW_CHARS;
  assertPositiveSafeInteger('maxChars', maxChars);
  assertNonNegativeSafeInteger('previewChars', previewChars);
  if (previewChars > maxChars) {
    throw new RangeError('previewChars must not exceed maxChars');
  }
  return messages.map((message) => ({
    ...message,
    parts: message.parts.map((part) => {
      if (part.type !== 'tool-result' || part.output === undefined) return part;
      const serialized =
        typeof part.output === 'string' ? part.output : JSON.stringify(part.output);
      if (serialized === undefined || serialized.length <= maxChars) return part;
      return {
        ...part,
        output: {
          omitted: true,
          totalChars: serialized.length,
          preview: serialized.slice(0, previewChars),
        },
      };
    }),
  }));
}

export type UnpackedPolicySummary<SUMMARY> =
  | {
      readonly completed: true;
      readonly summary: SUMMARY;
      readonly usage?: AgentUsage;
      readonly finishReason?: string;
      readonly responseId?: string;
      readonly modelId?: string;
    }
  | {
      readonly completed: false;
      readonly finishReason: string;
      readonly usage?: AgentUsage;
      readonly responseId?: string;
      readonly modelId?: string;
    };

function readOptionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`Compaction summarize ${field} must be a non-empty string`);
  }
  return value;
}

export function unpackPolicySummaryOutput<SUMMARY_SCHEMA extends ZodType>(
  schema: SUMMARY_SCHEMA,
  raw: unknown,
): UnpackedPolicySummary<z.infer<SUMMARY_SCHEMA>> {
  if (isRecord(raw) && Object.hasOwn(raw, 'summary')) {
    const keys = Object.keys(raw);
    const onlyEnvelopeKeys = keys.every((key) => SUMMARY_ENVELOPE_KEYS.has(key));
    const hasMetadataKey = keys.some((key) => key !== 'summary');
    if (onlyEnvelopeKeys && hasMetadataKey) {
      const hasUsage = Object.hasOwn(raw, 'usage') && raw.usage !== undefined;
      const usage = parseOptionalAgentUsage(raw.usage);
      if (hasUsage && usage === undefined) {
        throw new TypeError('Compaction summarize usage must be a valid AgentUsage');
      }
      const finishReason = readOptionalString(raw.finishReason, 'finishReason');
      const responseId = readOptionalString(raw.responseId, 'responseId');
      const modelId = readOptionalString(raw.modelId, 'modelId');
      if (finishReason !== undefined && finishReason !== 'stop') {
        return {
          completed: false,
          finishReason,
          ...(usage !== undefined && { usage }),
          ...(responseId !== undefined && { responseId }),
          ...(modelId !== undefined && { modelId }),
        };
      }
      return {
        completed: true,
        summary: schema.parse(raw.summary),
        ...(usage !== undefined && { usage }),
        ...(finishReason !== undefined && { finishReason }),
        ...(responseId !== undefined && { responseId }),
        ...(modelId !== undefined && { modelId }),
      };
    }
    if (onlyEnvelopeKeys) {
      const direct = schema.safeParse(raw);
      if (direct.success) return { completed: true, summary: direct.data };
      return { completed: true, summary: schema.parse(raw.summary) };
    }
  }
  return { completed: true, summary: schema.parse(raw) };
}
