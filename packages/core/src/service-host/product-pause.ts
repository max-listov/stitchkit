/**
 * Pause a product's running parts before backing up or restoring its data, and
 * bring back only what was running before.
 *
 * The record is written atomically (`0600`) BEFORE any part stops so a crash
 * mid-pause still lets `resume` restore every recorded part. Parts stopped by
 * the owner stay stopped; repeat `pause` merges without dropping prior entries;
 * `resume` deletes the record only after every recorded part starts cleanly.
 */
import { mkdir, readFile, rm } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';
import { z } from 'zod';
import { writeFileAtomic } from '../internal/atomic-file';
import { assertTimerMs } from '../internal/deadline';
import { errnoOf } from '../internal/errno';
import { messageOf } from '../internal/error-message';
import { withExclusiveLock } from '../internal/with-exclusive-lock';

const DEFAULT_LOCK_TIMEOUT_MS = 120_000;

/** Durable record written before stopping a product's parts. */
export const ProductPauseRecordSchema = z.strictObject({
  schemaVersion: z.literal(1),
  parts: z.array(z.string().min(1)),
});
/** Durable pause record shape; see {@link ProductPauseRecordSchema}. */
export type ProductPauseRecord = z.infer<typeof ProductPauseRecordSchema>;

/** Machine error code for {@link ProductPauseError}. */
export type ProductPauseErrorCode =
  | 'INVALID_CONFIG'
  | 'CORRUPT_RECORD'
  | 'UNKNOWN_PART'
  | 'STOP_FAILED'
  | 'START_FAILED';

/** Error thrown by {@link createProductPause} on invalid config, corrupt records, unknown parts or lifecycle failure. */
export class ProductPauseError extends Error {
  override readonly name = 'ProductPauseError';
  readonly code: ProductPauseErrorCode;
  readonly part?: string;

  constructor(
    code: ProductPauseErrorCode,
    message: string,
    options?: { readonly part?: string; readonly cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.code = code;
    if (options?.part !== undefined) this.part = options.part;
  }
}

/** One pausable part of a product: whether it should be restored, how to stop it, and how to start it again. */
export interface ProductPausePart {
  /** Whether this part is active (not owner-stopped) and should be recorded, stopped, and resumed. */
  isActive(): Promise<boolean>;
  /** Stop this part cleanly. */
  stop(): Promise<void>;
  /** Start this part again from whatever definition/build stands now, waiting until ready. */
  start(): Promise<void>;
}

/** Options for {@link createProductPause}. */
export interface ProductPauseOptions {
  /** Absolute path to the `0600` pause record JSON file. */
  readonly file: string;
  /** Named parts managed together by `pause()` and `resume()`. */
  readonly parts: Readonly<Record<string, ProductPausePart>>;
  /** Absolute path to the lock file serializing `pause` and `resume`. Default `${file}.lock`. */
  readonly lockPath?: string;
  /** Maximum milliseconds to wait for a concurrent `pause`/`resume` lock. Default `120_000`. */
  readonly lockTimeoutMs?: number;
}

/** Result returned by {@link ProductPause.pause}. */
export interface ProductPauseResult {
  /** Parts stopped during this `pause()` call. */
  readonly stopped: readonly string[];
  /** Complete list of parts currently recorded on disk to be started by `resume()`. */
  readonly recorded: readonly string[];
}

/** Result returned by {@link ProductPause.resume}. */
export interface ProductResumeResult {
  /** `false` when no pause record existed and nothing was touched. */
  readonly resumed: boolean;
  /** Parts started and confirmed ready during this `resume()` call. */
  readonly started: readonly string[];
}

/** Controller returned by {@link createProductPause}. */
export interface ProductPause {
  /** Record active parts (`0600`, before stopping) and stop them; repeat calls merge without dropping prior entries. */
  pause(): Promise<ProductPauseResult>;
  /** Start recorded parts from their standing definitions, wait until ready, and then remove the record. */
  resume(): Promise<ProductResumeResult>;
}

/** Structural service contract accepted by {@link servicePart} (both `SystemdService` and `MacosService`). */
export interface PausableService {
  status(): Promise<{ readonly installed: boolean; readonly stopped: boolean }>;
  stop(): Promise<unknown>;
  restart(): Promise<unknown>;
}

/**
 * Wrap a `SystemdService` or `MacosService` as a {@link ProductPausePart}.
 *
 * Uses the service's own `status().stopped` (the same owner-stopped rule
 * `install({ keepStopped: true })` reads), `stop()`, and `restart()`.
 */
export function servicePart(service: PausableService): ProductPausePart {
  return {
    async isActive() {
      const current = await service.status();
      return current.installed && !current.stopped;
    },
    async stop() {
      await service.stop();
    },
    async start() {
      await service.restart();
    },
  };
}

function uniqueOrdered(names: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const name of names) {
    if (seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

async function readPauseRecord(
  file: string,
  knownParts: ReadonlySet<string>,
): Promise<ProductPauseRecord | undefined> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return undefined;
    throw new ProductPauseError(
      'CORRUPT_RECORD',
      `Could not read pause record ${file}: ${messageOf(error)}`,
      { cause: error },
    );
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch (error) {
    throw new ProductPauseError(
      'CORRUPT_RECORD',
      `Corrupt pause record at ${file}: ${messageOf(error)}`,
      { cause: error },
    );
  }
  const validated = ProductPauseRecordSchema.safeParse(parsedJson);
  if (!validated.success) {
    throw new ProductPauseError(
      'CORRUPT_RECORD',
      `Invalid pause record schema at ${file}: ${validated.error.message}`,
      { cause: validated.error },
    );
  }
  const unknown = validated.data.parts.filter((name) => !knownParts.has(name));
  if (unknown.length > 0) {
    throw new ProductPauseError(
      'UNKNOWN_PART',
      `Pause record ${file} names unknown part(s): ${unknown.join(', ')}`,
    );
  }
  return validated.data;
}

async function writePauseRecord(file: string, parts: readonly string[]): Promise<void> {
  const record = ProductPauseRecordSchema.parse({
    schemaVersion: 1,
    parts: uniqueOrdered(parts),
  });
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFileAtomic(file, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
}

/**
 * Create a crash-safe `pause` / `resume` controller over a product's service
 * and app parts, serialized by an exclusive lock file.
 */
export function createProductPause(options: ProductPauseOptions): ProductPause {
  if (!isAbsolute(options.file)) {
    throw new ProductPauseError(
      'INVALID_CONFIG',
      `createProductPause file must be an absolute path: ${options.file}`,
    );
  }
  const lockPath = options.lockPath ?? `${options.file}.lock`;
  if (!isAbsolute(lockPath)) {
    throw new ProductPauseError(
      'INVALID_CONFIG',
      `createProductPause lockPath must be an absolute path: ${lockPath}`,
    );
  }
  const lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  if (lockTimeoutMs !== 0) {
    assertTimerMs('createProductPause lockTimeoutMs', lockTimeoutMs);
  }
  const entries = Object.entries(options.parts);
  for (const [name] of entries) {
    if (name.length === 0) {
      throw new ProductPauseError(
        'INVALID_CONFIG',
        'createProductPause part names must be non-empty strings',
      );
    }
  }
  const knownParts = new Set(entries.map(([name]) => name));
  const runLocked = async <T>(work: () => Promise<T>): Promise<T> => {
    await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });
    return withExclusiveLock(lockPath, work, {
      label: `product pause (${options.file})`,
      timeoutMs: lockTimeoutMs,
      mode: 0o600,
    });
  };

  return {
    pause() {
      return runLocked(async () => {
        const existing = await readPauseRecord(options.file, knownParts);
        const activeNow: string[] = [];
        for (const [name, part] of entries) {
          if (await part.isActive()) activeNow.push(name);
        }
        const merged = uniqueOrdered([...(existing?.parts ?? []), ...activeNow]);
        const recordChanged =
          merged.length > 0 &&
          (existing === undefined || merged.length !== existing.parts.length);
        if (recordChanged) {
          await writePauseRecord(options.file, merged);
        }
        const stopped: string[] = [];
        for (const name of activeNow) {
          const part = options.parts[name];
          if (!part) continue;
          try {
            await part.stop();
          } catch (error) {
            throw new ProductPauseError(
              'STOP_FAILED',
              `Failed to stop part "${name}": ${messageOf(error)}`,
              { part: name, cause: error },
            );
          }
          stopped.push(name);
        }
        return { stopped, recorded: merged };
      });
    },

    resume() {
      return runLocked(async () => {
        const existing = await readPauseRecord(options.file, knownParts);
        if (existing === undefined) {
          return { resumed: false, started: [] };
        }
        const started: string[] = [];
        for (const name of existing.parts) {
          const part = options.parts[name];
          if (!part) {
            throw new ProductPauseError(
              'UNKNOWN_PART',
              `Pause record ${options.file} names unknown part: ${name}`,
            );
          }
          try {
            await part.start();
          } catch (error) {
            throw new ProductPauseError(
              'START_FAILED',
              `Failed to start part "${name}": ${messageOf(error)}`,
              { part: name, cause: error },
            );
          }
          started.push(name);
        }
        await rm(options.file, { force: true });
        return { resumed: true, started };
      });
    },
  };
}
