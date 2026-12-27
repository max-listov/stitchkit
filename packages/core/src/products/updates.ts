/**
 * How a program that is installed keeps itself up to date: it looks for a newer release, remembers
 * what it learned and installs it when the product says that nobody is disturbed.
 */
import { readJsonOnce } from '../files/json-file-reading';
import { writeFileAtomicSync } from '../internal/atomic-file';
import { messageOf } from '../internal/error-message';
import { assertPositiveSafeInteger } from '../internal/positive-integer';
import { compareCliVersions } from '../internal/version-order';
import { oneLine } from './reason';
import { ProductVersionSchema } from './release';
import { type ProductUpdateRecord, ProductUpdateRecordSchema } from './update-record';

const DEFAULT_LOOK_EVERY_MS = 15 * 60_000;
const DEFAULT_RETRY_MS = 6 * 3_600_000;

const NOTHING_LEARNED: ProductUpdateRecord = {
  latest: null,
  builtAt: null,
  seenAt: null,
  checkedAt: null,
  problem: null,
  attempt: null,
};

/** The record in a file, for the service that updates itself and for the command line beside it. */
export interface ProductUpdateRecordFile {
  /** Nothing was learned when the file is missing or damaged; one that cannot be read throws. */
  read(): ProductUpdateRecord;
  /** Changes these fields and keeps the others. */
  write(change: Partial<ProductUpdateRecord>): void;
}

/** Opens the record of an installation. Its folder has to be there; the file is private. */
export function productUpdateRecordFile(path: string): ProductUpdateRecordFile {
  const read = (): ProductUpdateRecord => {
    const reading = readJsonOnce(path, ProductUpdateRecordSchema);
    if (reading.state === 'read') return reading.value;
    if (reading.state === 'unreadable')
      throw new Error(`${path} cannot be read: ${reading.detail}`);
    // Only a memory of the last look: the next one writes it again.
    return NOTHING_LEARNED;
  };
  return {
    read,
    write(change) {
      const next = ProductUpdateRecordSchema.parse({ ...read(), ...change });
      writeFileAtomicSync(path, `${JSON.stringify(next, null, 2)}\n`);
    },
  };
}

/** A newer release that is not installed yet. */
export interface WaitingProductUpdate {
  readonly version: string;
  /** What is installed; `null` when it is gone. */
  readonly installed: string | null;
  /** How long this installation has known about it. */
  readonly waitedMs: number;
}

/** What happens while an installation looks after itself. */
export type ProductUpdateEvent =
  /** A newer release was read for the first time. */
  | { readonly type: 'found'; readonly version: string }
  /** The newest release cannot be read. Said once for each reason. */
  | { readonly type: 'unreadable'; readonly problem: string; readonly cause: unknown }
  | {
      readonly type: 'installing';
      readonly version: string;
      readonly installed: string | null;
    }
  | {
      readonly type: 'failed';
      readonly version: string;
      readonly problem: string;
      readonly cause: unknown;
    };

/** Options of {@link createProductUpdates}. */
export interface ProductUpdatesOptions {
  readonly record: ProductUpdateRecordFile;
  /** The installed version, or `null` when its file is gone: then any release is installed. */
  readonly installed: () => string | null;
  /** Reads the newest release from wherever this installation gets it. */
  readonly latest: (
    signal: AbortSignal | undefined,
  ) => Promise<{ readonly version: string; readonly builtAt?: string }>;
  /** Whether nobody is disturbed now. Asked again at every run. Default: at once. */
  readonly mayInstall?: (update: WaitingProductUpdate) => boolean | Promise<boolean>;
  /** Installs this version, or starts what does. A rejection is written into the record. */
  readonly install: (version: string, signal: AbortSignal | undefined) => Promise<void>;
  /** The time between two looks. Default: 15 minutes. */
  readonly lookEveryMs?: number;
  /** The time before a version that did not install is tried again. Default: 6 hours. */
  readonly retryMs?: number;
  readonly onEvent?: (event: ProductUpdateEvent) => void;
  /** The current time in milliseconds. Default: `Date.now`. */
  readonly now?: () => number;
}

/** The updates of an installation, made by {@link createProductUpdates}. */
export interface ProductUpdates {
  /** One turn: looks when it is time, and installs what waits when nobody is disturbed. */
  run(signal?: AbortSignal): Promise<void>;
  /** Looks now, for example after the person chose another source. Installs nothing. */
  look(signal?: AbortSignal): Promise<void>;
}

/** What a program that updates itself does at every turn of its own schedule. */
export function createProductUpdates(options: ProductUpdatesOptions): ProductUpdates {
  const { record, onEvent, now = Date.now } = options;
  const { lookEveryMs = DEFAULT_LOOK_EVERY_MS, retryMs = DEFAULT_RETRY_MS } = options;
  assertPositiveSafeInteger('lookEveryMs', lookEveryMs);
  assertPositiveSafeInteger('retryMs', retryMs);
  const moment = () => new Date(now()).toISOString();
  /** A moment of a clock that was set back since is long ago, and not in the future. */
  const isPast = (at: string, ms: number) => {
    const passed = now() - Date.parse(at);
    return passed < 0 || passed >= ms;
  };
  const isNewer = (version: string, installed: string | null) =>
    installed === null ||
    (compareCliVersions(version, ProductVersionSchema.parse(installed)) ?? 0) > 0;

  async function look(signal?: AbortSignal): Promise<void> {
    const before = record.read();
    try {
      const { version, builtAt = null } = await options.latest(signal);
      const isKnown = version === before.latest;
      record.write({
        ...{ latest: version, builtAt, checkedAt: moment(), problem: null },
        seenAt: isKnown ? before.seenAt : moment(),
      });
      if (!isKnown && isNewer(version, options.installed()))
        onEvent?.({ type: 'found', version });
    } catch (cause) {
      signal?.throwIfAborted();
      const problem = oneLine(messageOf(cause));
      record.write({ checkedAt: moment(), problem });
      if (problem !== before.problem) onEvent?.({ type: 'unreadable', problem, cause });
    }
  }

  async function turn(signal?: AbortSignal): Promise<void> {
    const { checkedAt } = record.read();
    if (checkedAt === null || isPast(checkedAt, lookEveryMs)) await look(signal);
    const { latest: version, seenAt, attempt } = record.read();
    const installed = options.installed();
    if (version === null || !isNewer(version, installed)) return;
    if (attempt?.version === version && !isPast(attempt.at, retryMs)) {
      // One that was installed and is gone now did not fail.
      const isGone = installed === null && attempt.problem === null;
      if (!isGone) return;
    }
    const waitedMs = seenAt === null ? 0 : Math.max(0, now() - Date.parse(seenAt));
    const mayInstall = await options.mayInstall?.({ version, installed, waitedMs });
    if (mayInstall === false) return;
    signal?.throwIfAborted();
    const at = moment();
    // Written first: the installation may end this process, and the one after it must know.
    record.write({ attempt: { version, at, problem: null } });
    onEvent?.({ type: 'installing', version, installed });
    try {
      await options.install(version, signal);
    } catch (cause) {
      signal?.throwIfAborted();
      const problem = oneLine(messageOf(cause));
      record.write({ attempt: { version, at, problem } });
      onEvent?.({ type: 'failed', version, problem, cause });
    }
  }

  let running: Promise<void> | undefined;
  return {
    look,
    run(signal) {
      running ??= turn(signal).finally(() => {
        running = undefined;
      });
      return running;
    },
  };
}
