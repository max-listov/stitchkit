import { realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { createMutationQueue } from '../internal/mutation-queue';
import { ActiveJournalFile } from './diagnostic-journal-active-file';
import {
  createJournalCompressor,
  type JournalCompressor,
} from './diagnostic-journal-compressor';
import type {
  DiagnosticJournalCompression,
  DiagnosticJournalLockPolicy,
  DiagnosticJournalStartupRefusalPolicy,
  DiagnosticJournalStartupScan,
  DiagnosticJournalStatus,
  DiagnosticJournalTerminalPhase,
} from './diagnostic-journal-contract';
import {
  GenerationSlots,
  listDiagnosticJournalGenerations,
  removeIfPresent,
} from './diagnostic-journal-generations';
import { acquireDiagnosticJournalLock } from './diagnostic-journal-lock';
import {
  createStartupRefusalHandler,
  type DiagnosticJournalQuarantinedFile,
  listQuarantinedFiles,
} from './diagnostic-journal-quarantine';
import type { DiagnosticJournalRecoveryStatus } from './diagnostic-journal-read-contract';
import { inspectDiagnosticJournalRecovery } from './diagnostic-journal-recovery';

export interface DiagnosticJournalStorageSnapshot {
  readonly currentFileBytes: number;
  readonly retainedFiles: number;
  readonly totalBytes: number;
  readonly compression?: NonNullable<DiagnosticJournalStatus['compression']>;
  readonly rotations: number;
  readonly partialTails: number;
  readonly recovery?: DiagnosticJournalRecoveryStatus;
}

export interface DiagnosticJournalStorageAppendResult
  extends DiagnosticJournalStorageSnapshot {
  readonly rotated: boolean;
}

export interface DiagnosticJournalStorage {
  /** This storage took its lock by reclaiming one whose owner was provably gone. */
  readonly reclaimedStale: boolean;
  append(bytes: Uint8Array): Promise<DiagnosticJournalStorageAppendResult>;
  snapshot(): DiagnosticJournalStorageSnapshot;
  close(): Promise<void>;
}

export class DiagnosticJournalStorageError extends Error {
  constructor(
    public readonly phase: DiagnosticJournalTerminalPhase,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'DiagnosticJournalStorageError';
  }
}

interface RotatingStorageConfig {
  readonly path: string;
  readonly maxFileBytes: number;
  readonly maxFiles: number;
  readonly mode: number;
  readonly lock: DiagnosticJournalLockPolicy;
  readonly scan: DiagnosticJournalStartupScan;
  readonly onStartupRefusal: DiagnosticJournalStartupRefusalPolicy;
  readonly compression: DiagnosticJournalCompression;
  readonly onCompressionFailure: (error: unknown) => void;
  /** The process epoch; it names the files this open moves aside. */
  readonly epoch: string;
  readonly machineIdentity?: string;
}

/** One exclusive local writer. The lock is deliberately not a cross-crash lease. */
export async function createRotatingDiagnosticJournalStorage(
  config: RotatingStorageConfig,
): Promise<DiagnosticJournalStorage> {
  if (!isAbsolute(config.path) || resolve(config.path) !== config.path) {
    throw new TypeError('Diagnostic journal path must be normalized and absolute');
  }
  const parent = await realpath(dirname(config.path));
  const journalPath = resolve(parent, basename(config.path));

  const lockPath = `${journalPath}.lock`;
  const { lock, reclaimedStale } = await acquireDiagnosticJournalLock(
    lockPath,
    config.mode,
    config.lock,
    config.machineIdentity,
  );
  const active = new ActiveJournalFile(journalPath, config.mode);
  let rotations = 0;
  let partialTails = 0;
  let recovery: DiagnosticJournalRecoveryStatus | undefined;
  let closed = false;

  /** Names of generations are changed by a rotation and by the compressor, never at once. */
  const naming = createMutationQueue();
  let slots = new GenerationSlots(journalPath, config.maxFiles);
  let compressor: JournalCompressor | undefined;

  const rotate = async (): Promise<void> => {
    try {
      await active.close();
      if (config.maxFiles === 1) await removeIfPresent(journalPath);
      else
        await naming(async () => {
          await slots.shift(active.bytes);
          compressor?.shifted();
        });
      rotations += 1;
      await active.open();
    } catch (error) {
      throw new DiagnosticJournalStorageError(
        'rotation',
        'Diagnostic journal rotation failed',
        { cause: error },
      );
    }
    compressor?.start();
  };

  const refuse = createStartupRefusalHandler(config.onStartupRefusal, config.epoch);
  try {
    const listing = await listDiagnosticJournalGenerations(
      journalPath,
      config.maxFiles,
      refuse,
    );
    slots = listing.slots;
    const quarantined: DiagnosticJournalQuarantinedFile[] = [...listing.quarantined];
    await active.open();
    if (await active.isTorn()) {
      partialTails += 1;
      if (config.maxFiles === 1) {
        // No slot to rotate the torn file into: it is refused, never truncated.
        const recovery =
          config.onStartupRefusal === 'fail'
            ? await inspectDiagnosticJournalRecovery({
                paths: [journalPath],
                maxLineBytes: config.maxFileBytes,
                scan: config.scan,
              })
            : undefined;
        await active.close();
        quarantined.push(
          await refuse({
            file: journalPath,
            reason: 'torn-without-retention-slot',
            ...(recovery && { recovery }),
          }),
        );
        await active.open();
      } else {
        await rotate();
      }
    }
    // Refuse destructive single-file recovery before applying ordinary retention.
    for (const path of [...listing.expired, ...listing.unfinished])
      await removeIfPresent(path);
    const inspected = await inspectDiagnosticJournalRecovery({
      paths: [...slots.paths(), journalPath],
      maxLineBytes: config.maxFileBytes,
      scan: config.scan,
      onUnreadable: async (file, error) => {
        if (file === journalPath) await active.close();
        quarantined.push(
          await refuse({
            file,
            // The shared open refuses a link or a non-file with a `TypeError`.
            reason: error instanceof TypeError ? 'not-a-regular-file' : 'unreadable',
            cause: error,
          }),
        );
        if (file === journalPath) await active.open();
        else slots.forget(file);
      },
    });
    const listed = listQuarantinedFiles(quarantined, listing.quarantinedEarlier);
    if (inspected.anomalies > 0 || listed.quarantined) {
      recovery = { ...inspected, ...listed };
    }
  } catch (error) {
    await active.close().catch(() => undefined);
    await lock.release().catch(() => undefined);
    throw error;
  }

  if (config.compression !== 'none') {
    compressor = createJournalCompressor({
      format: config.compression,
      path: journalPath,
      epoch: config.epoch,
      mode: config.mode,
      slots,
      naming,
      onFailure: config.onCompressionFailure,
    });
    compressor.start();
  }

  const snapshot = (): DiagnosticJournalStorageSnapshot => ({
    currentFileBytes: active.bytes,
    retainedFiles: slots.files + 1,
    totalBytes: active.bytes + slots.bytes,
    ...(compressor && { compression: compressor.status() }),
    rotations,
    partialTails,
    ...(recovery && { recovery }),
  });

  return {
    reclaimedStale,
    async append(bytes) {
      if (closed || !active.isOpen) {
        throw new DiagnosticJournalStorageError(
          'write',
          'Diagnostic journal storage is closed',
        );
      }
      let rotated = false;
      if (active.bytes > 0 && active.bytes + bytes.byteLength > config.maxFileBytes) {
        await rotate();
        rotated = true;
      }
      try {
        await active.append(bytes);
        return { ...snapshot(), rotated };
      } catch (error) {
        throw new DiagnosticJournalStorageError(
          'write',
          'Diagnostic journal write failed',
          {
            cause: error,
          },
        );
      }
    },
    snapshot,
    async close() {
      if (closed) return;
      closed = true;
      await compressor?.stop();
      await closeBoth(active, lock);
    },
  };
}

/** Closes the file and releases the lock, both attempted; the first failure is the cause. */
async function closeBoth(
  file: { close(): Promise<void> },
  lock: { release(): Promise<void> },
): Promise<void> {
  let failure: unknown;
  try {
    await file.close();
  } catch (error) {
    failure = error;
  }
  try {
    await lock.release();
  } catch (error) {
    failure ??= error;
  }
  if (failure !== undefined) {
    throw new DiagnosticJournalStorageError('close', 'Diagnostic journal close failed', {
      cause: failure,
    });
  }
}
