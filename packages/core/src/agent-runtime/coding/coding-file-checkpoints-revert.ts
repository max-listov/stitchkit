import { link, mkdir, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { errnoOf } from '../../internal/errno';
import {
  AGENT_FILE_CHECKPOINT_COVERAGE,
  AGENT_FILE_CHECKPOINT_COVERAGE_NOTICE,
  AgentFileCheckpointError,
  type AgentFileCheckpointIdentity,
  type AgentFileCheckpointImage,
  type AgentFileCheckpointLimits,
  type AgentFileCheckpointPreview,
  type AgentFileCheckpointReceipt,
  AgentFileCheckpointReceiptSchema,
  type AgentFileCheckpointRevert,
  AgentFileCheckpointRevertJournalSchema,
  AgentFileCheckpointRevertSchema,
  type AgentFileCheckpointsConfig,
} from './coding-file-checkpoints-contract';
import {
  checkpointImageHash,
  digestValue,
  readCheckpointImage,
  withCheckpointFileLocks,
  writeCheckpointImageFile,
} from './coding-file-checkpoints-files';
import {
  acquireGitIndexLease,
  listGitStagedPaths,
  resolveGitContext,
} from './coding-file-checkpoints-git';

export interface AggregatedCheckpointChange {
  path: string;
  root: string;
  before: AgentFileCheckpointImage;
  after: AgentFileCheckpointImage;
  tracked: boolean;
  conflict: {
    code: 'modified_after_agent' | 'staged' | 'preexisting_untracked' | 'discontinuity';
    path: string;
    message: string;
  } | null;
}

export interface CheckpointRevertDeps {
  readonly config: AgentFileCheckpointsConfig;
  readonly limits: AgentFileCheckpointLimits;
  resolveSafeTarget(root: string, relativePath: string): Promise<string>;
  aggregateChanges(
    identity: AgentFileCheckpointIdentity,
  ): Promise<AggregatedCheckpointChange[]>;
  buildPreview(
    identity: AgentFileCheckpointIdentity,
  ): Promise<AgentFileCheckpointPreview>;
}

async function applyOneRevertEntry(
  deps: CheckpointRevertDeps,
  entry: { path: string; held: string; applied: boolean },
  file: AggregatedCheckpointChange,
): Promise<void> {
  const target = await deps.resolveSafeTarget(file.root, file.path);
  if (file.after !== null) {
    let held = await readCheckpointImage(entry.held, deps.limits.maxFileBytes);
    if (!held) {
      const currentTarget = await readCheckpointImage(target, deps.limits.maxFileBytes);
      if (checkpointImageHash(currentTarget) !== checkpointImageHash(file.after)) {
        throw new AgentFileCheckpointError(
          'CONFLICT',
          `File changed before revert: ${file.path}`,
          { paths: [file.path] },
        );
      }
      await rename(target, entry.held);
      await deps.config.observe?.('withdrawn', file.path);
      held = await readCheckpointImage(entry.held, deps.limits.maxFileBytes);
    }
    if (checkpointImageHash(held) !== checkpointImageHash(file.after)) {
      await link(entry.held, target).catch((error: unknown) => {
        if (errnoOf(error) !== 'EEXIST') throw error;
      });
      throw new AgentFileCheckpointError(
        'CONFLICT',
        `File changed during revert; displaced inode retained: ${file.path}`,
        { paths: [file.path] },
      );
    }
  }
  const current = await readCheckpointImage(target, deps.limits.maxFileBytes, true);
  if (file.before !== null) {
    const prepared = `${entry.held}.restore`;
    const preparedImage = await readCheckpointImage(
      prepared,
      deps.limits.maxFileBytes,
      true,
    );
    if (
      preparedImage &&
      checkpointImageHash(preparedImage) !== checkpointImageHash(file.before)
    ) {
      await rename(prepared, `${prepared}.incomplete-${crypto.randomUUID()}`);
    }
    if (
      !preparedImage ||
      checkpointImageHash(preparedImage) !== checkpointImageHash(file.before)
    ) {
      await writeCheckpointImageFile(prepared, file.before);
    }
    if (!current) {
      await mkdir(path.dirname(target), { recursive: true });
      await link(prepared, target);
    } else if (checkpointImageHash(current) !== checkpointImageHash(file.before)) {
      throw new AgentFileCheckpointError(
        'CONFLICT',
        `Concurrent edit preserved instead of overwriting: ${file.path}`,
        { paths: [file.path] },
      );
    }
    await deps.config.observe?.('published', file.path);
    await unlink(prepared);
  } else if (current) {
    throw new AgentFileCheckpointError(
      'CONFLICT',
      `New file appeared concurrently and was preserved: ${file.path}`,
      { paths: [file.path] },
    );
  }
}

export async function applyCheckpointRevert(
  deps: CheckpointRevertDeps,
  input: AgentFileCheckpointRevert,
): Promise<AgentFileCheckpointReceipt> {
  const request = AgentFileCheckpointRevertSchema.parse(input);
  const fingerprint = digestValue(JSON.stringify(request));
  const known = await deps.config.store.getRevert(request.requestKey);
  if (known && known.fingerprint !== fingerprint) {
    throw new AgentFileCheckpointError(
      'IDEMPOTENCY_CONFLICT',
      `Checkpoint revert requestKey ${request.requestKey} was reused with different parameters`,
    );
  }
  if (known?.receipt) return AgentFileCheckpointReceiptSchema.parse(known.receipt);
  const identity = { conversationId: request.conversationId, runId: request.runId };
  const changes = await deps.aggregateChanges(identity);
  const firstChange = changes[0];
  if (!firstChange) {
    throw new AgentFileCheckpointError(
      'NOTHING_TO_REVERT',
      'No reversible file edits were recorded for this run',
    );
  }
  return withCheckpointFileLocks(
    changes.map((file) => path.resolve(file.root, file.path)),
    async () => {
      const git = await resolveGitContext(firstChange.root);
      const release = git
        ? await acquireGitIndexLease(git.index, request.requestKey)
        : undefined;
      try {
        let journal = await deps.config.store.getRevert(request.requestKey);
        if (!journal) {
          const preview = await deps.buildPreview(identity);
          if (preview.revision !== request.revision) {
            throw new AgentFileCheckpointError(
              'STALE_PREVIEW',
              'Checkpoint preview is stale; generate a new preview before reverting',
            );
          }
          const conflicts = preview.files
            .filter((file) => file.conflict !== null)
            .map((file) => file.path);
          if (conflicts.length > 0) {
            throw new AgentFileCheckpointError(
              'CONFLICT',
              `Revert refused due to conflicting files: ${conflicts.join(', ')}`,
              { paths: conflicts },
            );
          }
          const recovery = path.join(deps.config.recoveryRoot, request.requestKey);
          await mkdir(recovery, { recursive: true, mode: 0o700 });
          journal = AgentFileCheckpointRevertJournalSchema.parse({
            requestKey: request.requestKey,
            fingerprint,
            paths: changes.map((file, index) => ({
              path: file.path,
              held: path.join(recovery, `${index}.held`),
              applied: false,
            })),
            receipt: null,
          });
          await deps.config.store.putRevert(journal);
          await deps.config.observe?.('prepared', '');
        }
        if (git) {
          const remainingStaged = await listGitStagedPaths(
            firstChange.root,
            journal.paths.filter((entry) => !entry.applied).map((entry) => entry.path),
          );
          if (remainingStaged.length > 0) {
            throw new AgentFileCheckpointError(
              'CONFLICT',
              `Incomplete revert halted because files are staged in the Git index: ${remainingStaged.join(', ')}`,
              { paths: remainingStaged },
            );
          }
        }
        for (const entry of journal.paths) {
          if (entry.applied) continue;
          const file = changes.find((candidate) => candidate.path === entry.path);
          if (!file) {
            throw new AgentFileCheckpointError(
              'CONFLICT',
              `Checkpoint write set changed before revert completed: ${entry.path}`,
              { paths: [entry.path] },
            );
          }
          await applyOneRevertEntry(deps, entry, file);
          entry.applied = true;
          await deps.config.store.putRevert(journal);
          await deps.config.observe?.('applied', entry.path);
        }
        const firstHeld = journal.paths[0];
        if (!firstHeld) {
          throw new AgentFileCheckpointError(
            'NOTHING_TO_REVERT',
            'Checkpoint revert journal has no recorded paths',
          );
        }
        const receipt = AgentFileCheckpointReceiptSchema.parse({
          conversationId: request.conversationId,
          runId: request.runId,
          requestKey: request.requestKey,
          revision: request.revision,
          appliedAt: new Date().toISOString(),
          coverage: AGENT_FILE_CHECKPOINT_COVERAGE,
          coverageNote: AGENT_FILE_CHECKPOINT_COVERAGE_NOTICE,
          restored: journal.paths.map((entry) => entry.path),
          recoveryDirectory: path.dirname(firstHeld.held),
        });
        await deps.config.store.putRevert({ ...journal, receipt });
        return receipt;
      } finally {
        await release?.();
      }
    },
  );
}
