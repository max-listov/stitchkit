import { type FileHandle, open, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { errnoOf } from '../../internal/errno';
import { runNativeCommand } from '../../process/command';
import { AgentFileCheckpointError } from './coding-file-checkpoints-contract';
import { digestValue } from './coding-file-checkpoints-files';

const GIT_TIMEOUT_MS = 10_000;
const GIT_MAX_OUTPUT_BYTES = 4_000_000;
const GIT_LEASE_OWNER = 'stitchkit-file-checkpoint';

const GitLeaseMarkerSchema = z
  .object({
    owner: z.literal(GIT_LEASE_OWNER),
    requestKey: z.string().min(1),
    pid: z.int().positive(),
  })
  .strict();

export interface CheckpointGitContext {
  top: string;
  index: string;
}

const textDecoder = new TextDecoder();

async function runGit(
  root: string,
  args: readonly string[],
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  const result = await runNativeCommand({
    executable: 'git',
    args: ['-C', root, ...args],
    envPolicy: 'ambient',
    capture: true,
    timeoutMs: GIT_TIMEOUT_MS,
    maxOutputBytes: GIT_MAX_OUTPUT_BYTES,
  });
  return {
    exitCode: result.exitCode,
    stdout: textDecoder.decode(result.stdout),
    stderr: textDecoder.decode(result.stderr),
  };
}

export async function resolveGitContext(
  root: string,
): Promise<CheckpointGitContext | null> {
  const probe = await runGit(root, ['rev-parse', '--is-inside-work-tree']);
  if (probe.exitCode !== 0) {
    if (probe.stderr.includes('not a git repository')) return null;
    throw new Error(`git rev-parse failed: ${probe.stderr.trim()}`);
  }
  const topResult = await runGit(root, ['rev-parse', '--show-toplevel']);
  if (topResult.exitCode !== 0) {
    throw new Error(`git rev-parse --show-toplevel failed: ${topResult.stderr.trim()}`);
  }
  const indexResult = await runGit(root, ['rev-parse', '--git-path', 'index']);
  if (indexResult.exitCode !== 0) {
    throw new Error(
      `git rev-parse --git-path index failed: ${indexResult.stderr.trim()}`,
    );
  }
  const top = topResult.stdout.trim();
  const rawIndex = indexResult.stdout.trim();
  const index = path.isAbsolute(rawIndex) ? rawIndex : path.resolve(root, rawIndex);
  return { top, index };
}

export async function readGitIndexHash(indexPath: string): Promise<string | null> {
  try {
    return digestValue(await readFile(indexPath));
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return null;
    throw error;
  }
}

export async function isGitTracked(root: string, relativePath: string): Promise<boolean> {
  const result = await runGit(root, ['ls-files', '--error-unmatch', '--', relativePath]);
  if (result.exitCode === 0) return result.stdout.trim() !== '';
  if (result.exitCode === 1) return false;
  throw new Error(`git ls-files failed: ${result.stderr.trim()}`);
}

export async function listGitStagedPaths(
  root: string,
  paths: readonly string[],
): Promise<string[]> {
  if (paths.length === 0) return [];
  const result = await runGit(root, [
    'diff',
    '--cached',
    '--relative',
    '--name-only',
    '-z',
    '--',
    ...paths,
  ]);
  if (result.exitCode !== 0) {
    throw new Error(`git diff --cached failed: ${result.stderr.trim()}`);
  }
  return result.stdout.split('\0').filter(Boolean);
}

function parseLeaseMarker(raw: string): z.infer<typeof GitLeaseMarkerSchema> | null {
  try {
    const parsed = GitLeaseMarkerSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Hold Git's standard writer exclusion (`index.lock`) without reading or changing index entries.
 * A crash-owned lock is recoverable only by the exact durable revert request once its pid is gone.
 */
export async function acquireGitIndexLease(
  indexPath: string,
  requestKey: string,
): Promise<() => Promise<void>> {
  const lockPath = `${indexPath}.lock`;
  const marker = JSON.stringify({
    owner: GIT_LEASE_OWNER,
    requestKey,
    pid: process.pid,
  });
  let handle: FileHandle;
  try {
    handle = await open(lockPath, 'wx', 0o600);
  } catch (error) {
    if (errnoOf(error) !== 'EEXIST') throw error;
    const raw = await readFile(lockPath, 'utf8').catch(() => '');
    const existing = parseLeaseMarker(raw);
    if (!existing || existing.requestKey !== requestKey) {
      throw new AgentFileCheckpointError('INDEX_BUSY', 'Git index is busy');
    }
    try {
      process.kill(existing.pid, 0);
      throw new AgentFileCheckpointError(
        'INDEX_BUSY',
        'Checkpoint revert operation is still active',
      );
    } catch (probeError) {
      if (errnoOf(probeError) !== 'ESRCH') throw probeError;
    }
    await unlink(lockPath);
    handle = await open(lockPath, 'wx', 0o600);
  }
  try {
    await handle.writeFile(marker);
    await handle.sync();
  } finally {
    await handle.close();
  }
  return async () => {
    const current = await readFile(lockPath, 'utf8');
    if (current !== marker) {
      throw new AgentFileCheckpointError('INDEX_BUSY', 'Git index lock changed owner');
    }
    await unlink(lockPath);
  };
}
