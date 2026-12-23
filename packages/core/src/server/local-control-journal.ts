/**
 * Append-only `0600` JSONL call journal for local control sockets with
 * serialized single-backup rotation (`<path>.1`).
 *
 * Lives directly in `src/server/` (zero dependency on `src/application/`) to
 * preserve the acyclic module graph (`import-graph.test.ts`). Records only
 * metadata (`at`, `method`, `path`, `status`, `durationMs`, optional
 * `errorCode`, and sanitized self-reported `client`) — never request bodies,
 * query strings, `Authorization` headers, or response payloads.
 */
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, rename } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import { errnoOf } from '../internal/errno';
import { assertPositiveSafeInteger } from '../internal/positive-integer';

const DEFAULT_MAX_JOURNAL_BYTES = 1024 * 1024;
const DEFAULT_MAX_PENDING_WRITES = 256;
const JOURNAL_FILE_MODE = 0o600;
const JOURNAL_DIR_MODE = 0o700;

const ReportedClientSchema = z.strictObject({
  verified: z.literal(false),
  client: z.string().min(1).optional(),
  harness: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  session: z.string().min(1).optional(),
  machine: z.string().min(1).optional(),
});

/** Zod schema for one local-control call-journal line. */
export const LocalControlJournalEntrySchema = z.strictObject({
  at: z.string().min(1),
  method: z.string().min(1),
  path: z.string().min(1),
  status: z.int().min(100).max(599),
  durationMs: z.number().nonnegative(),
  errorCode: z.string().min(1).optional(),
  client: ReportedClientSchema,
});

/** One validated record written to a {@link LocalControlJournal}. */
export type LocalControlJournalEntry = z.infer<typeof LocalControlJournalEntrySchema>;

/** Options for {@link createLocalControlJournal}. */
export interface LocalControlJournalConfig {
  /** Absolute or relative path of the JSONL journal file (`0600`). */
  readonly path: string;
  /** Maximum file size in bytes before rotating to `<path>.1`. Default 1 MiB. */
  readonly maxFileBytes?: number;
  /**
   * Maximum number of pending writes (including the currently executing disk
   * write) queued in memory before excess entries are dropped and reported to
   * `onError`. Default `256`.
   */
  readonly maxPendingWrites?: number;
  /** Optional observer invoked if writing, rotating, or queueing the journal fails. */
  readonly onError?: (error: unknown) => void;
}

/** Serialized append-only JSONL journal for local control listeners. */
export interface LocalControlJournal {
  readonly path: string;
  /** Append one validated metadata entry, rotating to `<path>.1` when needed. */
  append(entry: LocalControlJournalEntry): Promise<void>;
  /** Wait for all queued appends and rotations to finish writing to disk. */
  flush(): Promise<void>;
}

function openAppendFlags(): number {
  return (
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_APPEND |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0)
  );
}

async function assertBackupTargetSafe(backupPath: string): Promise<void> {
  try {
    const info = await lstat(backupPath);
    if (!info.isFile()) {
      throw new Error(
        `[stitchkit] Local control journal backup "${backupPath}" is not a regular file`,
      );
    }
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return;
    throw error;
  }
}

async function openPrivateRegularAppend(filePath: string) {
  // biome-ignore lint/plugin/no-mkdir-mode: JOURNAL_DIR_MODE is 0o700, which a umask does not narrow.
  await mkdir(dirname(filePath), { recursive: true, mode: JOURNAL_DIR_MODE });
  const handle = await open(filePath, openAppendFlags(), JOURNAL_FILE_MODE);
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new Error(
        `[stitchkit] Local control journal "${filePath}" is not a regular file`,
      );
    }
    if ((info.mode & 0o777) !== JOURNAL_FILE_MODE) {
      await handle.chmod(JOURNAL_FILE_MODE);
    }
    return { handle, size: info.size };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

/**
 * Create an append-only `0600` JSONL call journal with serialized writes and
 * single-generation rotation (`<path>.1`). Survives restrictive process `umask`
 * via explicit `fchmod(0o600)` on the opened descriptor and refuses symlinks or
 * non-regular files at both `<path>` and `<path>.1`.
 */
export function createLocalControlJournal(
  config: LocalControlJournalConfig,
): LocalControlJournal {
  if (typeof config.path !== 'string' || config.path.trim().length === 0) {
    throw new TypeError(
      '[stitchkit] createLocalControlJournal: path must be a non-empty string',
    );
  }
  assertPositiveSafeInteger(
    'createLocalControlJournal maxFileBytes',
    config.maxFileBytes,
  );
  assertPositiveSafeInteger(
    'createLocalControlJournal maxPendingWrites',
    config.maxPendingWrites,
  );
  const maxFileBytes = config.maxFileBytes ?? DEFAULT_MAX_JOURNAL_BYTES;
  const maxPendingWrites = config.maxPendingWrites ?? DEFAULT_MAX_PENDING_WRITES;
  const backupPath = `${config.path}.1`;

  interface PendingWrite {
    readonly line: string;
    readonly resolve: () => void;
  }
  const pendingWrites: PendingWrite[] = [];
  let inFlight = 0;
  let draining: Promise<void> | undefined;

  const notifyError = (error: unknown): void => {
    try {
      config.onError?.(error);
    } catch {
      // A failing error observer must never reject the journal queue.
    }
  };

  const writeLine = async (line: string): Promise<void> => {
    const bytes = Buffer.byteLength(line, 'utf8');
    let opened: Awaited<ReturnType<typeof openPrivateRegularAppend>> | undefined =
      await openPrivateRegularAppend(config.path);
    try {
      if (opened.size > 0 && opened.size + bytes > maxFileBytes) {
        const current = opened.handle;
        opened = undefined;
        await current.close();
        await assertBackupTargetSafe(backupPath);
        await rename(config.path, backupPath);
        opened = await openPrivateRegularAppend(config.path);
      }
      await opened.handle.write(line, null, 'utf8');
    } finally {
      if (opened !== undefined) {
        await opened.handle.close().catch(() => undefined);
      }
    }
  };

  const ensureDraining = (): void => {
    if (draining !== undefined) return;
    draining = (async () => {
      try {
        while (pendingWrites.length > 0) {
          const item = pendingWrites.shift();
          if (!item) break;
          inFlight = 1;
          try {
            await writeLine(item.line);
          } catch (error) {
            notifyError(error);
          } finally {
            inFlight = 0;
            item.resolve();
          }
        }
      } finally {
        inFlight = 0;
        draining = undefined;
        if (pendingWrites.length > 0) ensureDraining();
      }
    })();
  };

  return {
    path: config.path,
    append(entry) {
      const validated = LocalControlJournalEntrySchema.parse(entry);
      const line = `${JSON.stringify(validated)}\n`;
      if (inFlight + pendingWrites.length >= maxPendingWrites) {
        notifyError(
          new Error(
            `[stitchkit] Local control journal pending write limit (${maxPendingWrites}) exceeded; dropping entry`,
          ),
        );
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        pendingWrites.push({ line, resolve });
        ensureDraining();
      });
    },
    async flush() {
      while (draining !== undefined) {
        await draining;
      }
    },
  };
}
