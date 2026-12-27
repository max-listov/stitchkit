import type { Dirent, Stats } from 'node:fs';
import { lstat, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { abortReason, raceAbort } from '../../internal/abort-race';
import { errnoOf } from '../../internal/errno';
import { SandboxError } from './sandbox-contract';

const DIR_BATCH_SIZE = 16;
const STAT_BATCH_SIZE = 64;

export interface WorkspaceScanFsOps {
  readonly readdirEntries: (dir: string) => Promise<readonly Dirent[]>;
  readonly lstat: (targetPath: string) => Promise<Stats>;
  readonly stat: (targetPath: string) => Promise<Stats>;
}

export const DEFAULT_SCAN_FS_OPS: WorkspaceScanFsOps = {
  readdirEntries: (dir) => readdir(dir, { withFileTypes: true }),
  lstat: (targetPath) => lstat(targetPath),
  stat: (targetPath) => stat(targetPath),
};

export interface WalkState {
  visited: number;
  readonly maxEntries: number;
  readonly signal: AbortSignal;
  readonly fsOps: WorkspaceScanFsOps;
}

export interface WalkCallbacks {
  readonly onDirectory: (dirPath: string) => boolean;
  readonly onFile: (filePath: string, meta: Stats) => void;
  readonly onSymlink: (linkPath: string) => Promise<void>;
  readonly onOther?: (entryPath: string) => void;
}

function isUnknownDirent(entry: Dirent): boolean {
  return (
    !entry.isFile() &&
    !entry.isDirectory() &&
    !entry.isSymbolicLink() &&
    !entry.isFIFO() &&
    !entry.isSocket() &&
    !entry.isBlockDevice() &&
    !entry.isCharacterDevice()
  );
}

export async function runFsOrMissing<T>(
  operation: () => Promise<T>,
  signal: AbortSignal,
): Promise<T | undefined> {
  signal.throwIfAborted();
  try {
    return await raceAbort(operation(), signal);
  } catch (error) {
    if (signal.aborted) throw abortReason(signal);
    if (errnoOf(error) === 'ENOENT') return undefined;
    throw error;
  }
}

async function runBatched<T, R>(
  items: readonly T[],
  state: WalkState,
  worker: (item: T) => Promise<R>,
  onBatch: (results: readonly R[]) => void,
  shouldStop?: () => boolean,
): Promise<void> {
  for (let i = 0; i < items.length; i += STAT_BATCH_SIZE) {
    state.signal.throwIfAborted();
    if (shouldStop?.()) return;
    const chunk = items.slice(i, i + STAT_BATCH_SIZE);
    const results = await raceAbort(Promise.all(chunk.map(worker)), state.signal);
    onBatch(results);
    if (shouldStop?.()) return;
  }
}

export async function walkTrees(
  initialDirs: readonly string[],
  state: WalkState,
  callbacks: WalkCallbacks,
  shouldStop?: () => boolean,
): Promise<void> {
  const stack = [...initialDirs];
  while (stack.length > 0) {
    state.signal.throwIfAborted();
    if (shouldStop?.()) return;
    const dirBatch = stack.splice(0, DIR_BATCH_SIZE);
    const listed = await raceAbort(
      Promise.all(
        dirBatch.map(async (dir) => ({
          dir,
          entries: await runFsOrMissing(
            () => state.fsOps.readdirEntries(dir),
            state.signal,
          ),
        })),
      ),
      state.signal,
    );
    const filesToStat: string[] = [];
    const unknownToStat: string[] = [];
    const symlinks: string[] = [];
    for (const { dir, entries } of listed) {
      if (!entries) continue;
      for (const entry of entries) {
        state.signal.throwIfAborted();
        if (shouldStop?.()) return;
        state.visited += 1;
        if (state.visited > state.maxEntries) {
          throw new SandboxError(
            'SANDBOX_LIMIT',
            `Workspace security scan exceeded ${state.maxEntries} entries`,
          );
        }
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (callbacks.onDirectory(full)) stack.push(full);
        } else if (entry.isFile()) {
          filesToStat.push(full);
        } else if (entry.isSymbolicLink()) {
          symlinks.push(full);
        } else if (isUnknownDirent(entry)) {
          unknownToStat.push(full);
        } else {
          callbacks.onOther?.(full);
        }
      }
    }
    await runBatched(
      filesToStat,
      state,
      async (filePath) => ({
        filePath,
        meta: await runFsOrMissing(() => state.fsOps.lstat(filePath), state.signal),
      }),
      (stats) => {
        for (const { filePath, meta } of stats) {
          if (meta?.isFile()) callbacks.onFile(filePath, meta);
          if (shouldStop?.()) return;
        }
      },
      shouldStop,
    );
    await runBatched(
      unknownToStat,
      state,
      async (entryPath) => ({
        entryPath,
        meta: await runFsOrMissing(() => state.fsOps.lstat(entryPath), state.signal),
      }),
      (stats) => {
        for (const { entryPath, meta } of stats) {
          if (!meta) continue;
          if (meta.isDirectory()) {
            if (callbacks.onDirectory(entryPath)) stack.push(entryPath);
          } else if (meta.isFile()) {
            callbacks.onFile(entryPath, meta);
          } else if (meta.isSymbolicLink()) {
            symlinks.push(entryPath);
          } else {
            callbacks.onOther?.(entryPath);
          }
          if (shouldStop?.()) return;
        }
      },
      shouldStop,
    );
    await runBatched(
      symlinks,
      state,
      (linkPath) => callbacks.onSymlink(linkPath),
      () => undefined,
      shouldStop,
    );
  }
}
