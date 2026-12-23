import { rename } from 'node:fs/promises';
import { dirname } from 'node:path';
import { syncDirectory } from '../internal/atomic-publication';
import { closeAfter } from '../internal/close-after';
import { errnoOf } from '../internal/errno';
import type { MutationQueue } from '../internal/mutation-queue';
import { writeArchive } from './diagnostic-journal-archive';
import type { DiagnosticJournalStatus } from './diagnostic-journal-contract';
import {
  type GenerationSlots,
  generation,
  removeIfPresent,
  unfinishedArchive,
} from './diagnostic-journal-generations';
import { openJournalFile } from './diagnostic-journal-open';

type CompressionStatus = NonNullable<DiagnosticJournalStatus['compression']>;

interface JournalCompressorConfig {
  readonly format: CompressionStatus['format'];
  /** The journal's canonical path. */
  readonly path: string;
  readonly epoch: string;
  readonly mode: number;
  readonly slots: GenerationSlots;
  /** The queue rotation runs in: names change in one place at a time. */
  readonly naming: MutationQueue;
  readonly onFailure: (error: unknown) => void;
}

export interface JournalCompressor {
  status(): CompressionStatus;
  /** Compress every plain generation there is; does nothing while a run is on. */
  start(): void;
  /** Rotation moved every generation up by one. Called inside `naming`. */
  shifted(): void;
  /** Stop, remove an unfinished archive and wait for that. */
  stop(): Promise<void>;
}

/**
 * Compresses closed generations one at a time, beside the writer. Reading and packing touch no
 * name the writer uses, so a rotation waits at most for one rename or one unlink. The original is
 * removed only when its archive is on the disk under its own name, so a process that dies at any
 * point leaves the generation whole in one of the two forms.
 */
export function createJournalCompressor(
  config: JournalCompressorConfig,
): JournalCompressor {
  const { path, slots, naming } = config;
  const unfinished = unfinishedArchive(path, config.epoch);
  const stopping = new AbortController();
  let running: Promise<void> | undefined;
  /** Where the generation being compressed is now; rotation moves it. */
  let current: number | undefined;
  let failures = 0;
  let lastFailureCode: string | undefined;

  /** The generation is still there, whichever number it has by now. */
  const place = (): number | undefined =>
    current !== undefined && slots.has(current, 'plain') ? current : undefined;

  const compress = async (index: number): Promise<void> => {
    current = index;
    let placed = false;
    try {
      // Opened inside the queue: between a name and its file a rotation could put another one.
      const source = await naming(async () => {
        const at = place();
        return at === undefined ? undefined : openJournalFile(generation(path, at));
      });
      if (!source) return;
      const packed = await closeAfter(source.handle, () =>
        writeArchive(source, unfinished, config.mode, stopping.signal),
      );
      placed = await naming(async () => {
        const at = place();
        if (at === undefined) return false;
        await rename(unfinished, generation(path, at, 'archive'));
        slots.record(at, 'archive', packed);
        return true;
      });
      if (!placed) return;
      await syncDirectory(dirname(path));
      await naming(async () => {
        const at = place();
        if (at === undefined) return;
        await removeIfPresent(generation(path, at));
        slots.record(at, 'plain', undefined);
      });
    } catch (error) {
      if (placed) await naming(dropArchive).catch(() => undefined);
      throw error;
    } finally {
      current = undefined;
      await removeIfPresent(unfinished).catch(() => undefined);
    }
  };

  /** The original stays, so the archive beside it goes and the next run makes it again. */
  const dropArchive = async (): Promise<void> => {
    const at = place();
    if (at === undefined) return;
    await removeIfPresent(generation(path, at, 'archive'));
    slots.record(at, 'archive', undefined);
  };

  const run = async (): Promise<void> => {
    for (;;) {
      const [index] = slots.only('plain');
      if (index === undefined || stopping.signal.aborted) return;
      try {
        await compress(index);
      } catch (error) {
        if (stopping.signal.aborted) return;
        failures += 1;
        lastFailureCode = errnoOf(error);
        config.onFailure(error);
        return;
      }
    }
  };

  return {
    status() {
      const compressedFiles = slots.only('archive').length;
      return {
        format: config.format,
        pendingFiles: slots.files - compressedFiles,
        compressedFiles,
        failures,
        ...(lastFailureCode !== undefined && { lastFailureCode }),
      };
    },
    start() {
      if (stopping.signal.aborted) return;
      running ??= run().finally(() => {
        running = undefined;
      });
    },
    shifted() {
      if (current !== undefined) current += 1;
    },
    async stop() {
      stopping.abort();
      await running;
    },
  };
}
