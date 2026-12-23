import type { z } from 'zod';
import { createDrainableBoundedChannel } from '../internal/channel';
import { assertTimerMs } from '../internal/deadline';
import {
  admittedEventJson,
  coalesceFrameBatch,
  createFrameSerializer,
  drainFailedBatch,
  type PendingFrame,
  REFUSED_SUBMIT_RESULTS,
} from './diagnostic-journal-admission';
import {
  type DiagnosticJournal,
  DiagnosticJournalCloseResultSchema,
  type DiagnosticJournalFailure,
  type DiagnosticJournalLimits,
  DiagnosticJournalLimitsSchema,
  type DiagnosticJournalRefusalReason,
  type DiagnosticJournalState,
  type DiagnosticJournalStatus,
  DiagnosticJournalStatusSchema,
  type DiagnosticJournalSubmitResult,
  type DiagnosticJournalTerminalPhase,
  type DiagnosticJournalWaitOptions,
  DiagnosticJournalWaitResultSchema,
} from './diagnostic-journal-contract';
import {
  type DiagnosticJournalStorage,
  DiagnosticJournalStorageError,
} from './diagnostic-journal-storage';

interface DiagnosticJournalManagerConfig<SCHEMA extends z.ZodType> {
  readonly eventSchema: SCHEMA;
  readonly epoch: string;
  readonly limits: DiagnosticJournalLimits;
  readonly lock: DiagnosticJournalStatus['lock'];
  readonly onFailure?: (failure: DiagnosticJournalFailure) => void | Promise<void>;
}

type WaitOutcome = 'settled' | 'timed-out' | 'cancelled';

function waitBudget(options: DiagnosticJournalWaitOptions): number | undefined {
  if (options.timeoutMs === undefined) return undefined;
  assertTimerMs('Diagnostic journal timeoutMs', options.timeoutMs);
  return options.timeoutMs;
}

const NO_REFUSALS: Readonly<Record<DiagnosticJournalRefusalReason, number>> = {
  closed: 0,
  failed: 0,
  invalid: 0,
  oversized: 0,
  'item-capacity': 0,
  'byte-capacity': 0,
};

/** Resolve once `predicate` holds after some progress, or on the budget or the signal. */
function waitForProgress(
  progressWaiters: Set<() => void>,
  predicate: () => boolean,
  options: DiagnosticJournalWaitOptions,
): Promise<WaitOutcome> {
  const timeoutMs = waitBudget(options);
  if (predicate()) return Promise.resolve('settled');
  if (options.signal?.aborted) return Promise.resolve('cancelled');
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (outcome: WaitOutcome): void => {
      if (settled) return;
      settled = true;
      progressWaiters.delete(onProgress);
      options.signal?.removeEventListener('abort', onAbort);
      if (timer) clearTimeout(timer);
      resolve(outcome);
    };
    const onProgress = (): void => {
      if (predicate()) finish('settled');
    };
    const onAbort = (): void => finish('cancelled');
    progressWaiters.add(onProgress);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (timeoutMs !== undefined) timer = setTimeout(() => finish('timed-out'), timeoutMs);
    onProgress();
  });
}

/** Hand a failure to the operator's callback; what the callback throws stays with it. */
export function reportJournalFailure(
  onFailure: ((failure: DiagnosticJournalFailure) => void | Promise<void>) | undefined,
  failure: DiagnosticJournalFailure,
): void {
  if (!onFailure) return;
  void Promise.resolve()
    .then(() => onFailure(failure))
    .catch(() => undefined);
}

interface JournalCounters {
  state: DiagnosticJournalState;
  received: number;
  accepted: number;
  refused: number;
  readonly refusals: Record<DiagnosticJournalRefusalReason, number>;
  written: number;
  failedRecords: number;
  pendingItems: number;
  pendingBytes: number;
  inFlight: boolean;
  rotationFailures: number;
  lastAcceptedSequence: number;
  lastWrittenSequence: number;
  lastSettledSequence: number;
  lastFailure:
    | { readonly phase: DiagnosticJournalTerminalPhase; readonly sequence?: number }
    | undefined;
  physicalClosed: boolean;
}

function createJournalCounters(): JournalCounters {
  return {
    state: 'open',
    received: 0,
    accepted: 0,
    refused: 0,
    refusals: { ...NO_REFUSALS },
    written: 0,
    failedRecords: 0,
    pendingItems: 0,
    pendingBytes: 0,
    inFlight: false,
    rotationFailures: 0,
    lastAcceptedSequence: 0,
    lastWrittenSequence: 0,
    lastSettledSequence: 0,
    lastFailure: undefined,
    physicalClosed: false,
  };
}

function buildDiagnosticJournalStatus(
  epoch: string,
  limits: DiagnosticJournalLimits,
  lock: DiagnosticJournalStatus['lock'],
  counters: JournalCounters,
  file: ReturnType<DiagnosticJournalStorage['snapshot']>,
): DiagnosticJournalStatus {
  return DiagnosticJournalStatusSchema.parse({
    state: counters.state,
    epoch,
    limits,
    lock,
    received: counters.received,
    accepted: counters.accepted,
    refused: counters.refused,
    refusals: counters.refusals,
    written: counters.written,
    failedRecords: counters.failedRecords,
    pendingItems: counters.pendingItems,
    pendingBytes: counters.pendingBytes,
    inFlight: counters.inFlight,
    rotations: file.rotations,
    rotationFailures: counters.rotationFailures,
    partialTails: file.partialTails,
    currentFileBytes: file.currentFileBytes,
    retainedFiles: file.retainedFiles,
    totalBytes: file.totalBytes,
    ...(file.compression && { compression: file.compression }),
    ...(file.recovery && { recovery: file.recovery }),
    ...(counters.lastAcceptedSequence > 0 && {
      lastAcceptedSequence: counters.lastAcceptedSequence,
    }),
    ...(counters.lastWrittenSequence > 0 && {
      lastWrittenSequence: counters.lastWrittenSequence,
    }),
    ...(counters.lastSettledSequence > 0 && {
      lastSettledSequence: counters.lastSettledSequence,
    }),
    ...(counters.lastFailure && { lastFailure: counters.lastFailure }),
  });
}

export function createDiagnosticJournalManager<SCHEMA extends z.ZodType>(
  config: DiagnosticJournalManagerConfig<SCHEMA>,
  storage: DiagnosticJournalStorage,
): DiagnosticJournal<z.input<SCHEMA>> {
  const limits = DiagnosticJournalLimitsSchema.parse(config.limits);
  const serializer = createFrameSerializer(config.epoch, config.eventSchema);
  const { channel, drainWhile } = createDrainableBoundedChannel<PendingFrame>({
    policy: 'ordered',
    maxItems: limits.maxPendingItems,
    maxBytes: limits.maxPendingBytes,
    sizeOf: (frame) => frame.bytes.byteLength,
  });
  const counters = createJournalCounters();
  const progressWaiters = new Set<() => void>();

  const isFailed = (): boolean => counters.state === 'failed';

  const notifyProgress = (): void => {
    for (const waiter of progressWaiters) waiter();
  };

  const markFailure = (
    error: unknown,
    fallbackPhase: DiagnosticJournalTerminalPhase,
    sequence?: number,
  ): void => {
    const phase =
      error instanceof DiagnosticJournalStorageError ? error.phase : fallbackPhase;
    if (phase === 'rotation') counters.rotationFailures += 1;
    counters.lastFailure = { phase, ...(sequence !== undefined && { sequence }) };
    counters.state = 'failed';
    channel.close({ mode: 'drain' });
    reportJournalFailure(config.onFailure, {
      phase,
      error,
      ...(sequence !== undefined && { sequence }),
    });
  };

  const worker = (async (): Promise<void> => {
    for await (const first of channel) {
      counters.inFlight = true;
      let batchCount = 1;
      let batchBytes = first.bytes.byteLength;
      const firstSequence = first.sequence;
      let lastSequence = first.sequence;
      if (isFailed()) {
        const drained = drainFailedBatch(first, drainWhile);
        batchCount = drained.count;
        batchBytes = drained.bytes;
        lastSequence = drained.lastSequence;
        counters.failedRecords += batchCount;
      } else {
        try {
          const batch = coalesceFrameBatch(
            first,
            drainWhile,
            storage.snapshot().currentFileBytes,
            limits.maxFileBytes,
          );
          batchCount = batch.count;
          batchBytes = batch.bytes;
          lastSequence = batch.lastSequence;
          await storage.append(batch.payload);
          counters.written += batchCount;
          counters.lastWrittenSequence = lastSequence;
        } catch (error) {
          counters.failedRecords += batchCount;
          markFailure(error, 'write', firstSequence);
        }
      }
      counters.pendingItems -= batchCount;
      counters.pendingBytes -= batchBytes;
      counters.lastSettledSequence = lastSequence;
      counters.inFlight = false;
      notifyProgress();
    }
    try {
      await storage.close();
    } catch (error) {
      markFailure(error, 'close');
    }
    counters.physicalClosed = true;
    if (!isFailed()) counters.state = 'closed';
    notifyProgress();
  })();
  void worker.catch((error) => {
    markFailure(error, 'close');
    counters.physicalClosed = true;
    notifyProgress();
  });

  const refuse = (
    reason: DiagnosticJournalRefusalReason,
  ): DiagnosticJournalSubmitResult => {
    counters.refused += 1;
    counters.refusals[reason] += 1;
    return REFUSED_SUBMIT_RESULTS[reason];
  };

  const waitUntil = (predicate: () => boolean, options: DiagnosticJournalWaitOptions) =>
    waitForProgress(progressWaiters, predicate, options);

  return {
    submit(event) {
      counters.received += 1;
      if (counters.state === 'failed') return refuse('failed');
      if (counters.state !== 'open') return refuse('closed');
      const json = admittedEventJson(
        config.eventSchema,
        event,
        serializer.idempotentSchema,
      );
      if (json === undefined) return refuse('invalid');
      const { text: eventJson, bytes: eventBytes } = serializer.measureEventJson(json);
      if (eventBytes > limits.maxEventBytes) return refuse('oversized');
      if (counters.pendingItems >= limits.maxPendingItems) return refuse('item-capacity');

      const sequence = counters.lastAcceptedSequence + 1;
      const sequenceText = String(sequence);
      const frameBytes = serializer.measureFrameBytes(sequenceText, eventBytes);
      if (frameBytes > limits.maxFileBytes) return refuse('oversized');
      if (counters.pendingBytes + frameBytes > limits.maxPendingBytes) {
        return refuse('byte-capacity');
      }
      const bytes = serializer.encodeFrame(sequenceText, eventJson);
      const offered = channel.offer({ sequence, bytes });
      if (offered.outcome === 'refused') {
        return refuse(offered.reason === 'not-open' ? 'closed' : 'item-capacity');
      }
      counters.accepted += 1;
      counters.pendingItems += 1;
      counters.pendingBytes += bytes.byteLength;
      counters.lastAcceptedSequence = sequence;
      return Object.freeze({
        outcome: 'accepted',
        epoch: serializer.epoch,
        sequence,
      });
    },
    async flush(options = {}) {
      const throughSequence = counters.lastAcceptedSequence;
      const outcome = await waitUntil(
        () => counters.lastSettledSequence >= throughSequence,
        options,
      );
      return DiagnosticJournalWaitResultSchema.parse({
        outcome,
        state: counters.state,
        throughSequence,
        settledSequence: counters.lastSettledSequence,
      });
    },
    getStatus: () =>
      buildDiagnosticJournalStatus(
        serializer.epoch,
        limits,
        config.lock,
        counters,
        storage.snapshot(),
      ),
    async close(options = {}) {
      // Before the journal stops accepting: a refused close leaves it open.
      waitBudget(options);
      if (counters.state === 'open') {
        counters.state = 'draining';
        channel.close({ mode: 'drain' });
      }
      const wait = await waitUntil(() => counters.physicalClosed, options);
      return DiagnosticJournalCloseResultSchema.parse({
        outcome: wait === 'settled' ? 'closed' : wait,
        state: counters.state,
        pendingItems: counters.pendingItems,
      });
    },
  };
}
