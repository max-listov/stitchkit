import { createHash } from 'node:crypto';
import { lstat, open, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { errnoOf } from '../../internal/errno';
import {
  AgentFileCheckpointError,
  type AgentFileCheckpointImage,
} from './coding-file-checkpoints-contract';

export function digestValue(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

export function checkpointImageHash(image: AgentFileCheckpointImage): string | null {
  return image ? digestValue(JSON.stringify(image)) : null;
}

/**
 * Snapshot one ordinary file with its permission bits, or return `null` when absent.
 * Refuses symlinks, non-regular files, hardlinked files (unless `allowLinks`), and oversized files.
 */
export async function readCheckpointImage(
  filePath: string,
  maxFileBytes: number,
  allowLinks = false,
): Promise<AgentFileCheckpointImage> {
  try {
    const metadata = await lstat(filePath);
    if (!metadata.isFile() || (!allowLinks && metadata.nlink !== 1)) {
      throw new AgentFileCheckpointError(
        'UNSUPPORTED_FILE',
        `Checkpoint requires an ordinary file without hardlinks: ${filePath}`,
        { paths: [filePath] },
      );
    }
    if (metadata.size > maxFileBytes) {
      throw new AgentFileCheckpointError(
        'BUDGET_EXCEEDED',
        `Checkpoint file exceeds ${maxFileBytes} bytes: ${filePath}`,
        { paths: [filePath] },
      );
    }
    const bytes = await readFile(filePath);
    return { bytes: bytes.toString('base64'), mode: metadata.mode & 0o777 };
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return null;
    throw error;
  }
}

/**
 * Create a new staging file with exact permission bits (surviving restrictive umask)
 * and fsync its contents before returning.
 */
export async function writeCheckpointImageFile(
  filePath: string,
  value: Exclude<AgentFileCheckpointImage, null>,
): Promise<void> {
  const mode = value.mode & 0o777;
  const file = await open(filePath, 'wx', mode);
  try {
    await file.writeFile(Buffer.from(value.bytes, 'base64'));
    await file.chmod(mode);
    await file.sync();
  } finally {
    await file.close();
  }
}

/**
 * Resolve `requestedTarget` against `canonicalRoot`. When an absolute target enters the
 * workspace through a symlinked ancestor of `canonicalRoot` (for example macOS `/var` ->
 * `/private/var`), rewrite only the matching root prefix to `canonicalRoot` while keeping
 * workspace-relative segments verbatim so downstream checks still refuse internal symlinks.
 */
export async function resolveInputUnderCanonicalRoot(
  canonicalRoot: string,
  requestedTarget: string,
): Promise<string> {
  if (!path.isAbsolute(requestedTarget)) {
    return path.resolve(canonicalRoot, requestedTarget);
  }
  const rawTarget = path.resolve(requestedTarget);
  if (
    rawTarget === canonicalRoot ||
    rawTarget.startsWith(`${canonicalRoot}${path.sep}`)
  ) {
    return rawTarget;
  }
  let cursor = rawTarget;
  const tail: string[] = [];
  for (;;) {
    try {
      const resolved = await realpath(cursor);
      if (resolved === canonicalRoot) {
        return tail.length === 0
          ? canonicalRoot
          : path.join(canonicalRoot, ...tail.reverse());
      }
    } catch (error) {
      if (errnoOf(error) !== 'ENOENT') return rawTarget;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) return rawTarget;
    tail.push(path.basename(cursor));
    cursor = parent;
  }
}

export function workspaceRelativePath(root: string, target: string): string {
  const relative = path.relative(root, target).split(path.sep).join('/');
  if (
    !relative ||
    path.isAbsolute(relative) ||
    relative === '..' ||
    relative.startsWith('../')
  ) {
    throw new AgentFileCheckpointError(
      'PATH_REFUSED',
      `Checkpoint path escaped the workspace: ${target}`,
      { paths: [target] },
    );
  }
  return relative;
}

const fileLocks = new Map<string, Promise<unknown>>();

function withSingleFileLock<T>(filePath: string, action: () => Promise<T>): Promise<T> {
  const previous = fileLocks.get(filePath) ?? Promise.resolve();
  const next = previous.then(action, action);
  fileLocks.set(filePath, next);
  const cleanup = () => {
    if (fileLocks.get(filePath) === next) fileLocks.delete(filePath);
  };
  void next.then(cleanup, cleanup);
  return next;
}

/** Acquire process-local file locks in deterministic lexical order to avoid deadlocks. */
export function withCheckpointFileLocks<T>(
  paths: readonly string[],
  action: () => Promise<T>,
): Promise<T> {
  const ordered = [...new Set(paths)].sort();
  const acquire = (index: number): Promise<T> => {
    const entry = ordered[index];
    return entry ? withSingleFileLock(entry, () => acquire(index + 1)) : action();
  };
  return acquire(0);
}
