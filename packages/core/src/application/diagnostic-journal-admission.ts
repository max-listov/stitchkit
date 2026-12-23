import { z } from 'zod';
import { type JsonValue, projectJsonTracked } from '../internal/json-stringify';
import { isProvablyIdempotentJsonSchema } from '../internal/zod-idempotent-json';
import type {
  DiagnosticJournalRefusalReason,
  DiagnosticJournalSubmitResult,
} from './diagnostic-journal-contract';

export interface PendingFrame {
  readonly sequence: number;
  readonly bytes: Uint8Array;
}

export interface CoalescedBatch {
  readonly payload: Uint8Array;
  readonly count: number;
  readonly bytes: number;
  readonly firstSequence: number;
  readonly lastSequence: number;
}

export interface FrameSerializer {
  readonly epoch: string;
  readonly idempotentSchema: boolean;
  measureEventJson(json: JsonValue): { readonly text: string; readonly bytes: number };
  measureFrameBytes(sequenceText: string, eventBytes: number): number;
  encodeFrame(sequenceText: string, eventJson: string): Uint8Array;
}

const FRAME_MIDDLE_AND_SUFFIX_BYTES = Buffer.byteLength(',"event":}\n', 'utf8');

export const REFUSED_SUBMIT_RESULTS: Readonly<
  Record<DiagnosticJournalRefusalReason, DiagnosticJournalSubmitResult>
> = Object.freeze({
  closed: Object.freeze({ outcome: 'refused', reason: 'closed' }),
  failed: Object.freeze({ outcome: 'refused', reason: 'failed' }),
  invalid: Object.freeze({ outcome: 'refused', reason: 'invalid' }),
  oversized: Object.freeze({ outcome: 'refused', reason: 'oversized' }),
  'item-capacity': Object.freeze({ outcome: 'refused', reason: 'item-capacity' }),
  'byte-capacity': Object.freeze({ outcome: 'refused', reason: 'byte-capacity' }),
});

/**
 * The event as the journal keeps it: as `JSON.stringify` writes it, and only if the reader's
 * `eventSchema` reads that form back — an optional field left `undefined` is accepted, a `Date` a
 * `z.date()` field would not read back, a cycle or a BigInt is refused rather than thrown.
 *
 * When `idempotentSchema` holds and `projectJsonTracked` made no change, the projected value is
 * identical to `parsed.data` and the second `safeParse` is provably redundant.
 */
export function admittedEventJson(
  schema: z.ZodType,
  event: unknown,
  idempotentSchema: boolean,
): JsonValue | undefined {
  const parsed = schema.safeParse(event);
  if (!parsed.success) return undefined;
  const projected = projectJsonTracked(parsed.data);
  if (!projected.ok) return undefined;
  if (idempotentSchema && !projected.mutated) return projected.value;
  return schema.safeParse(projected.value).success ? projected.value : undefined;
}

/**
 * Validates `epoch` once, classifies `eventSchema` once, and builds a single-pass JSONL frame
 * sizer/encoder whose output is byte-identical to `JSON.stringify(DiagnosticJournalFrame) + '\n'`.
 */
export function createFrameSerializer(
  rawEpoch: string,
  eventSchema: z.ZodType,
): FrameSerializer {
  const epoch = z.uuid().parse(rawEpoch);
  const idempotentSchema = isProvablyIdempotentJsonSchema(eventSchema);
  const encoder = new TextEncoder();
  const framePrefix = `{"schemaVersion":1,"epoch":${JSON.stringify(epoch)},"sequence":`;
  const framePrefixBytes = Buffer.byteLength(framePrefix, 'utf8');

  return {
    epoch,
    idempotentSchema,
    measureEventJson(json) {
      const text = JSON.stringify(json);
      return { text, bytes: Buffer.byteLength(text, 'utf8') };
    },
    measureFrameBytes(sequenceText, eventBytes) {
      return (
        framePrefixBytes +
        sequenceText.length +
        FRAME_MIDDLE_AND_SUFFIX_BYTES +
        eventBytes
      );
    },
    encodeFrame(sequenceText, eventJson) {
      return encoder.encode(`${framePrefix}${sequenceText},"event":${eventJson}}\n`);
    },
  };
}

export interface DrainedBatchSummary {
  readonly count: number;
  readonly bytes: number;
  readonly lastSequence: number;
}

/**
 * Drains `first` plus every already-queued frame after a terminal storage failure so pending
 * counters settle cleanly without calling `storage.append` again.
 */
export function drainFailedBatch(
  first: PendingFrame,
  drainWhile: (shouldTake: (frame: PendingFrame) => boolean) => PendingFrame[],
): DrainedBatchSummary {
  const rest = drainWhile(() => true);
  let bytes = first.bytes.byteLength;
  let lastSequence = first.sequence;
  for (const frame of rest) {
    bytes += frame.bytes.byteLength;
    lastSequence = frame.sequence;
  }
  return { count: 1 + rest.length, bytes, lastSequence };
}

/**
 * Coalesces `first` with already-queued frames up to the rotation-safe byte budget so that
 * neither the current file nor a freshly rotated generation ever exceeds `maxFileBytes`.
 */
export function coalesceFrameBatch(
  first: PendingFrame,
  drainWhile: (shouldTake: (frame: PendingFrame) => boolean) => PendingFrame[],
  currentFileBytes: number,
  maxFileBytes: number,
): CoalescedBatch {
  const fitsCurrent =
    currentFileBytes === 0 || currentFileBytes + first.bytes.byteLength <= maxFileBytes;
  const batchBudget = fitsCurrent ? maxFileBytes - currentFileBytes : maxFileBytes;
  let batchBytes = first.bytes.byteLength;
  const extra = drainWhile((next) => {
    if (batchBytes + next.bytes.byteLength > batchBudget) return false;
    batchBytes += next.bytes.byteLength;
    return true;
  });

  if (extra.length === 0) {
    return {
      payload: first.bytes,
      count: 1,
      bytes: batchBytes,
      firstSequence: first.sequence,
      lastSequence: first.sequence,
    };
  }

  const payload = new Uint8Array(batchBytes);
  payload.set(first.bytes, 0);
  let offset = first.bytes.byteLength;
  let lastSequence = first.sequence;
  for (const frame of extra) {
    payload.set(frame.bytes, offset);
    offset += frame.bytes.byteLength;
    lastSequence = frame.sequence;
  }
  return {
    payload,
    count: 1 + extra.length,
    bytes: batchBytes,
    firstSequence: first.sequence,
    lastSequence,
  };
}
