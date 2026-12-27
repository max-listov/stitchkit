import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { errnoOf } from '../../internal/errno';
import {
  AGENT_FILE_CHECKPOINT_COVERAGE,
  AGENT_FILE_CHECKPOINT_COVERAGE_NOTICE,
  type AgentFileCheckpointConflict,
  AgentFileCheckpointError,
  type AgentFileCheckpointIdentity,
  AgentFileCheckpointIdentitySchema,
  type AgentFileCheckpointImage,
  type AgentFileCheckpointLimits,
  type AgentFileCheckpointPreview,
  AgentFileCheckpointPreviewSchema,
  type AgentFileCheckpoints,
  type AgentFileCheckpointsConfig,
  type AgentFileCheckpointWrite,
  type AgentFileCheckpointWriter,
  AgentFileCheckpointWriteSchema,
  resolveFileCheckpointLimits,
} from './coding-file-checkpoints-contract';
import {
  checkpointImageHash,
  digestValue,
  readCheckpointImage,
  resolveInputUnderCanonicalRoot,
  workspaceRelativePath,
} from './coding-file-checkpoints-files';
import {
  isGitTracked,
  listGitStagedPaths,
  readGitIndexHash,
  resolveGitContext,
} from './coding-file-checkpoints-git';
import {
  type AggregatedCheckpointChange,
  applyCheckpointRevert,
} from './coding-file-checkpoints-revert';
import type { AgentCodingWriteHooks } from './coding-tool-contract';

interface CheckpointRuntime {
  readonly config: AgentFileCheckpointsConfig;
  readonly limits: AgentFileCheckpointLimits;
}

function recordByteSize(record: AgentFileCheckpointWrite): number {
  return (record.before?.bytes.length ?? 0) + (record.after?.bytes.length ?? 0);
}

function decodeUtf8OrNull(image: AgentFileCheckpointImage): string | null {
  return image ? Buffer.from(image.bytes, 'base64').toString('utf8') : null;
}

async function authorizePathChain(
  runtime: CheckpointRuntime,
  relativePath: string,
): Promise<void> {
  if (!runtime.config.authorizePath) return;
  const segments = relativePath.split('/');
  for (let depth = 1; depth <= segments.length; depth += 1) {
    const segmentPath = segments.slice(0, depth).join('/');
    if (!(await runtime.config.authorizePath({ path: segmentPath }))) {
      throw new AgentFileCheckpointError(
        'PATH_REFUSED',
        `Checkpoint path denied by policy: ${relativePath}`,
        { paths: [relativePath] },
      );
    }
  }
}

async function resolveSafeTarget(
  runtime: CheckpointRuntime,
  root: string,
  relativePath: string,
): Promise<string> {
  if (
    relativePath.includes('\0') ||
    relativePath.includes('\\') ||
    path.isAbsolute(relativePath)
  ) {
    throw new AgentFileCheckpointError(
      'PATH_REFUSED',
      `Checkpoint path is not a safe workspace-relative path: ${relativePath}`,
      { paths: [relativePath] },
    );
  }
  const segments = relativePath.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) {
    throw new AgentFileCheckpointError(
      'PATH_REFUSED',
      `Checkpoint path contains invalid segments: ${relativePath}`,
      { paths: [relativePath] },
    );
  }
  await authorizePathChain(runtime, relativePath);
  const canonicalRoot = await realpath(root);
  const expected = path.resolve(canonicalRoot, relativePath);
  let current = canonicalRoot;
  for (let index = 0; index < segments.length - 1; index += 1) {
    const next = path.join(current, segments[index] ?? '');
    try {
      const real = await realpath(next);
      if (real !== next) {
        throw new AgentFileCheckpointError(
          'PATH_REFUSED',
          `Checkpoint path was redirected by a symlink: ${relativePath}`,
          { paths: [relativePath] },
        );
      }
      current = real;
    } catch (error) {
      if (errnoOf(error) === 'ENOENT') break;
      throw error;
    }
  }
  workspaceRelativePath(canonicalRoot, expected);
  return expected;
}

async function resolveRequestedTarget(
  runtime: CheckpointRuntime,
  requestedRoot: string,
  requestedTarget: string,
): Promise<{ root: string; relativePath: string; target: string }> {
  const root = await realpath(requestedRoot);
  const resolvedInput = await resolveInputUnderCanonicalRoot(root, requestedTarget);
  const relativePath = workspaceRelativePath(root, resolvedInput);
  const target = await resolveSafeTarget(runtime, root, relativePath);
  return { root, relativePath, target };
}

async function prepareWriteRecord(
  runtime: CheckpointRuntime,
  identity: AgentFileCheckpointIdentity,
  requestedRoot: string,
  requestedTarget: string,
  next: string | Uint8Array | null,
  explicitMode?: number,
): Promise<{ write: AgentFileCheckpointWrite; target: string }> {
  const parsedIdentity = AgentFileCheckpointIdentitySchema.parse(identity);
  const { root, relativePath, target } = await resolveRequestedTarget(
    runtime,
    requestedRoot,
    requestedTarget,
  );
  const before = await readCheckpointImage(target, runtime.limits.maxFileBytes);
  const existing = (await runtime.config.store.listWrites(parsedIdentity)).map((row) =>
    AgentFileCheckpointWriteSchema.parse(row),
  );
  const nextBytes =
    next === null
      ? null
      : typeof next === 'string'
        ? Buffer.from(next, 'utf8')
        : Buffer.from(next);
  if (nextBytes && nextBytes.byteLength > runtime.limits.maxFileBytes) {
    throw new AgentFileCheckpointError(
      'BUDGET_EXCEEDED',
      `Checkpoint file exceeds ${runtime.limits.maxFileBytes} bytes: ${relativePath}`,
      { paths: [relativePath] },
    );
  }
  const afterImage: AgentFileCheckpointImage = nextBytes
    ? {
        bytes: nextBytes.toString('base64'),
        mode:
          explicitMode !== undefined
            ? explicitMode & 0o777
            : (before?.mode ?? 0o666 & ~process.umask()),
      }
    : null;
  const nextSize = (before?.bytes.length ?? 0) + (afterImage?.bytes.length ?? 0);
  const totalBytes = existing.reduce((sum, row) => sum + recordByteSize(row), 0);
  if (
    existing.length >= runtime.limits.maxWritesPerRun ||
    totalBytes + nextSize > runtime.limits.maxRunBytes
  ) {
    throw new AgentFileCheckpointError(
      'BUDGET_EXCEEDED',
      'File checkpoint budget exceeded for this run',
      { paths: [relativePath] },
    );
  }
  const git = await resolveGitContext(root);
  const write = AgentFileCheckpointWriteSchema.parse({
    id: crypto.randomUUID(),
    ...parsedIdentity,
    root,
    path: relativePath,
    before,
    after: afterImage,
    tracked: git ? await isGitTracked(root, relativePath) : true,
    state: 'pending',
  });
  await runtime.config.store.putWrite(write);
  return { write, target };
}

async function acknowledgeWriteRecord(
  runtime: CheckpointRuntime,
  write: AgentFileCheckpointWrite,
  target: string,
): Promise<void> {
  const observed = await readCheckpointImage(target, runtime.limits.maxFileBytes);
  if (checkpointImageHash(observed) !== checkpointImageHash(write.after)) {
    if (
      observed &&
      write.after &&
      write.before === null &&
      observed.bytes === write.after.bytes
    ) {
      await runtime.config.store.putWrite(
        AgentFileCheckpointWriteSchema.parse({
          ...write,
          after: observed,
          state: 'done',
        }),
      );
      return;
    }
    throw new AgentFileCheckpointError(
      'INCOMPLETE_WRITE',
      `File changed before checkpoint acknowledgement: ${write.path}`,
      { paths: [write.path] },
    );
  }
  await runtime.config.store.putWrite(
    AgentFileCheckpointWriteSchema.parse({ ...write, state: 'done' }),
  );
}

async function aggregateChanges(
  runtime: CheckpointRuntime,
  identity: AgentFileCheckpointIdentity,
): Promise<AggregatedCheckpointChange[]> {
  const rows = (await runtime.config.store.listWrites(identity)).map((row) =>
    AgentFileCheckpointWriteSchema.parse(row),
  );
  const files = new Map<string, AggregatedCheckpointChange>();
  for (const write of rows) {
    const target = await resolveSafeTarget(runtime, write.root, write.path);
    if (write.state === 'pending') {
      const current = await readCheckpointImage(target, runtime.limits.maxFileBytes);
      const currentHash = checkpointImageHash(current);
      if (currentHash === checkpointImageHash(write.before)) continue;
      if (currentHash === checkpointImageHash(write.after)) {
        await runtime.config.store.putWrite(
          AgentFileCheckpointWriteSchema.parse({ ...write, state: 'done' }),
        );
      } else {
        throw new AgentFileCheckpointError(
          'INCOMPLETE_WRITE',
          `Incomplete write for ${write.path}: current bytes do not match checkpoint receipt`,
          { paths: [write.path] },
        );
      }
    }
    const known = files.get(write.path);
    const discontinuity =
      known !== undefined &&
      (known.root !== write.root ||
        checkpointImageHash(known.after) !== checkpointImageHash(write.before));
    files.set(write.path, {
      path: write.path,
      root: write.root,
      before: known ? known.before : write.before,
      after: write.after,
      tracked: known ? known.tracked : write.tracked,
      conflict:
        known?.conflict ??
        (discontinuity
          ? {
              code: 'discontinuity',
              path: write.path,
              message: `File was modified outside checkpoints between agent edits: ${write.path}`,
            }
          : null),
    });
  }
  return [...files.values()].filter(
    (entry) => checkpointImageHash(entry.before) !== checkpointImageHash(entry.after),
  );
}

async function buildPreview(
  runtime: CheckpointRuntime,
  input: AgentFileCheckpointIdentity,
): Promise<AgentFileCheckpointPreview> {
  const identity = AgentFileCheckpointIdentitySchema.parse(input);
  const changes = await aggregateChanges(runtime, identity);
  const roots = new Set(changes.map((file) => file.root));
  if (roots.size > 1) {
    throw new AgentFileCheckpointError(
      'CONFLICT',
      'Checkpoint spans multiple workspace roots',
      { paths: changes.map((file) => file.path) },
    );
  }
  const root = changes[0]?.root;
  const git = root ? await resolveGitContext(root) : null;
  const stagedPaths =
    git && root
      ? await listGitStagedPaths(
          root,
          changes.map((file) => file.path),
        )
      : [];
  const observed = [];
  for (const file of changes) {
    const target = await resolveSafeTarget(runtime, file.root, file.path);
    const current = await readCheckpointImage(target, runtime.limits.maxFileBytes);
    const conflict: AgentFileCheckpointConflict | null =
      file.conflict ??
      (stagedPaths.includes(file.path)
        ? {
            code: 'staged',
            path: file.path,
            message: `File is staged in the Git index: ${file.path}`,
          }
        : null) ??
      (!file.tracked && file.before !== null
        ? {
            code: 'preexisting_untracked',
            path: file.path,
            message: `File existed as untracked before this run: ${file.path}`,
          }
        : null) ??
      (checkpointImageHash(current) !== checkpointImageHash(file.after)
        ? {
            code: 'modified_after_agent',
            path: file.path,
            message: `File changed after the agent edit: ${file.path}`,
          }
        : null);
    observed.push({
      path: file.path,
      before: decodeUtf8OrNull(file.before),
      after: decodeUtf8OrNull(file.after),
      beforeMode: file.before ? file.before.mode : null,
      afterMode: file.after ? file.after.mode : null,
      conflict,
      hash: checkpointImageHash(current),
      mode: current?.mode,
    });
  }
  const revision = digestValue(
    JSON.stringify({
      identity,
      changes,
      observed,
      index: git ? await readGitIndexHash(git.index) : null,
    }),
  );
  return AgentFileCheckpointPreviewSchema.parse({
    ...identity,
    revision,
    coverage: AGENT_FILE_CHECKPOINT_COVERAGE,
    coverageNote: AGENT_FILE_CHECKPOINT_COVERAGE_NOTICE,
    files: observed.map(({ hash: _hash, mode: _mode, ...entry }) => entry),
  });
}

/**
 * Create a durable file checkpoint service for recording, previewing, and safely
 * reverting edits made by `write_file` / `edit_file` (and explicit file deletions).
 */
export function createAgentFileCheckpoints(
  config: AgentFileCheckpointsConfig,
): AgentFileCheckpoints {
  if (!path.isAbsolute(config.recoveryRoot)) {
    throw new Error('File checkpoint recoveryRoot must be an absolute path');
  }
  const runtime: CheckpointRuntime = {
    config,
    limits: resolveFileCheckpointLimits(config.limits),
  };
  const revertDeps = {
    config: runtime.config,
    limits: runtime.limits,
    resolveSafeTarget: (root: string, relativePath: string) =>
      resolveSafeTarget(runtime, root, relativePath),
    aggregateChanges: (identity: AgentFileCheckpointIdentity) =>
      aggregateChanges(runtime, identity),
    buildPreview: (identity: AgentFileCheckpointIdentity) =>
      buildPreview(runtime, identity),
  };
  const pending = new Set<Promise<unknown>>();
  const activeHookWrites = new Map<
    string,
    { readonly write: AgentFileCheckpointWrite; readonly target: string }
  >();
  let closing = false;
  let closed: Promise<void> | undefined;

  const accept = <T>(operation: () => Promise<T>): Promise<T> => {
    if (closing) {
      return Promise.reject(
        new AgentFileCheckpointError('CLOSING', 'File checkpoint service is closing'),
      );
    }
    const task = Promise.resolve().then(operation);
    pending.add(task);
    const settle = () => {
      pending.delete(task);
    };
    void task.then(settle, settle);
    return task;
  };

  return {
    writer(identity, requestedRoot): AgentFileCheckpointWriter {
      return {
        write: (requestedTarget, next, action) =>
          accept(async () => {
            const { write, target } = await prepareWriteRecord(
              runtime,
              identity,
              requestedRoot,
              requestedTarget,
              next,
            );
            await action();
            await acknowledgeWriteRecord(runtime, write, target);
          }),
        recordDeletion: (requestedTarget, action) =>
          accept(async () => {
            const { write, target } = await prepareWriteRecord(
              runtime,
              identity,
              requestedRoot,
              requestedTarget,
              null,
            );
            await action();
            await acknowledgeWriteRecord(runtime, write, target);
          }),
      };
    },
    writeHooks(identity, requestedRoot): AgentCodingWriteHooks {
      const parsedIdentity = AgentFileCheckpointIdentitySchema.parse(identity);
      const hookKey = (filePath: string) =>
        `${parsedIdentity.conversationId}\0${parsedIdentity.runId}\0${filePath}`;
      return {
        beforeWrite: (context) =>
          accept(async () => {
            const { write, target } = await prepareWriteRecord(
              runtime,
              parsedIdentity,
              requestedRoot,
              context.absolutePath,
              context.content,
              context.mode,
            );
            activeHookWrites.set(hookKey(context.absolutePath), { write, target });
          }),
        afterWrite: (context) =>
          accept(async () => {
            const key = hookKey(context.absolutePath);
            const active = activeHookWrites.get(key);
            if (!active) return undefined;
            activeHookWrites.delete(key);
            await acknowledgeWriteRecord(runtime, active.write, active.target);
            return undefined;
          }),
      };
    },
    preview: (identity) => accept(() => buildPreview(runtime, identity)),
    revert: (request) => accept(() => applyCheckpointRevert(revertDeps, request)),
    close(): Promise<void> {
      if (closed) return closed;
      closing = true;
      const finish = async () => {
        if (pending.size > 0) await Promise.allSettled([...pending]);
        await config.store.close?.();
      };
      closed = finish();
      return closed;
    },
  };
}
