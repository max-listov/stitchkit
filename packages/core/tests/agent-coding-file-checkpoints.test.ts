import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { readGitIndexHash } from '../src/agent-runtime/coding/coding-file-checkpoints-git';
import {
  AGENT_FILE_CHECKPOINT_COVERAGE,
  AgentFileCheckpointError,
  type AgentFileCheckpointRevertJournal,
  AgentFileCheckpointRevertJournalSchema,
  type AgentFileCheckpointStore,
  type AgentFileCheckpointWrite,
  AgentFileCheckpointWriteSchema,
  createAgentCodingTools,
  createAgentFileCheckpoints,
  createMemoryFileCheckpointStore,
} from '../src/entrypoints/agent-runtime/coding-tools';
import { runNativeCommand } from '../src/entrypoints/process';
import { instanceOf } from './support/narrow';
import { reapAfterEachTest, trackProcess } from './support/process-reaper';

reapAfterEachTest();

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const action of cleanup.splice(0)) await action();
});

const RowSchema = z.object({ payload: z.string() });

function createTestSqliteStore(filename: string): AgentFileCheckpointStore {
  const db = new Database(filename, { create: true });
  db.run(`CREATE TABLE IF NOT EXISTS file_writes (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    conversation_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    payload TEXT NOT NULL
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS file_reverts (
    request_key TEXT PRIMARY KEY,
    payload TEXT NOT NULL
  )`);
  return {
    listWrites(identity) {
      return db
        .query(
          'SELECT payload FROM file_writes WHERE conversation_id = ? AND run_id = ? ORDER BY seq',
        )
        .all(identity.conversationId, identity.runId)
        .map((row) =>
          AgentFileCheckpointWriteSchema.parse(JSON.parse(RowSchema.parse(row).payload)),
        );
    },
    putWrite(write: AgentFileCheckpointWrite) {
      db.query(
        `INSERT INTO file_writes(id, conversation_id, run_id, payload) VALUES(?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET payload = excluded.payload`,
      ).run(write.id, write.conversationId, write.runId, JSON.stringify(write));
    },
    getRevert(requestKey: string) {
      const row = db
        .query('SELECT payload FROM file_reverts WHERE request_key = ?')
        .get(requestKey);
      return row
        ? AgentFileCheckpointRevertJournalSchema.parse(
            JSON.parse(RowSchema.parse(row).payload),
          )
        : undefined;
    },
    putRevert(journal: AgentFileCheckpointRevertJournal) {
      db.query(
        `INSERT INTO file_reverts(request_key, payload) VALUES(?, ?)
         ON CONFLICT(request_key) DO UPDATE SET payload = excluded.payload`,
      ).run(journal.requestKey, JSON.stringify(journal));
    },
    close() {
      db.close();
    },
  };
}

async function runGit(root: string, ...args: string[]): Promise<void> {
  const result = await runNativeCommand({
    executable: 'git',
    args: ['-C', root, ...args],
    envPolicy: 'ambient',
    capture: true,
    timeoutMs: 10_000,
    maxOutputBytes: 1_048_576,
  });
  if (result.exitCode !== 0) {
    throw new Error(
      `git ${args.join(' ')} failed: ${new TextDecoder().decode(result.stderr)}`,
    );
  }
}

async function makeFixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'sk-checkpoint-worktree-'));
  const state = await mkdtemp(path.join(tmpdir(), 'sk-checkpoint-state-'));
  const dbPath = path.join(state, 'checkpoints.sqlite');
  const recoveryRoot = path.join(state, 'recovery');
  await runGit(root, 'init', '--quiet');
  await writeFile(path.join(root, 'owned.txt'), 'before\n');
  await chmod(path.join(root, 'owned.txt'), 0o644);
  await runGit(root, 'add', 'owned.txt');
  await runGit(
    root,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.com',
    'commit',
    '-qm',
    'fixture',
  );
  let store = createTestSqliteStore(dbPath);
  let service = createAgentFileCheckpoints({ store, recoveryRoot });
  const identity = { conversationId: crypto.randomUUID(), runId: 'run-1' };
  const write = (rel: string, content: string) =>
    service
      .writer(identity, root)
      .write(path.join(root, rel), content, () =>
        writeFile(path.join(root, rel), content),
      );
  const remove = (rel: string) =>
    service
      .writer(identity, root)
      .recordDeletion(path.join(root, rel), () => unlink(path.join(root, rel)));

  cleanup.push(async () => {
    await service.close();
    await rm(root, { recursive: true, force: true });
    await rm(state, { recursive: true, force: true });
  });

  return {
    root,
    state,
    dbPath,
    recoveryRoot,
    identity,
    write,
    remove,
    get store() {
      return store;
    },
    get service() {
      return service;
    },
    async restart() {
      await service.close();
      store = createTestSqliteStore(dbPath);
      service = createAgentFileCheckpoints({ store, recoveryRoot });
    },
  };
}

async function expectCheckpointError(
  promise: Promise<unknown>,
  code: AgentFileCheckpointError['code'],
  messageSubstring?: string,
): Promise<AgentFileCheckpointError> {
  try {
    await promise;
  } catch (error) {
    const err = instanceOf(error, AgentFileCheckpointError);
    expect(err.code).toBe(code);
    if (messageSubstring) expect(err.message).toContain(messageSubstring);
    return err;
  }
  throw new Error(`Expected AgentFileCheckpointError(${code})`);
}

describe('agent file checkpoints and revert', () => {
  test('restores modified files, deletes newly created files, restores deleted files with original mode, and preserves unrelated files and git index', async () => {
    const f = await makeFixture();
    await writeFile(path.join(f.root, 'script.sh'), '#!/bin/sh\necho hi\n');
    await chmod(path.join(f.root, 'script.sh'), 0o755);
    await runGit(f.root, 'add', 'script.sh');
    await runGit(
      f.root,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.com',
      'commit',
      '-qm',
      'add executable script',
    );
    await writeFile(path.join(f.root, 'personal.txt'), 'untouched');
    const indexBefore = await readGitIndexHash(path.join(f.root, '.git/index'));

    await f.write('owned.txt', 'after\n');
    await f.write('created.txt', 'new\n');
    await f.remove('script.sh');

    const preview = await f.service.preview(f.identity);
    expect(preview.coverage).toBe(AGENT_FILE_CHECKPOINT_COVERAGE);
    expect(preview.coverageNote).toContain('shell commands');
    expect(preview.files.map((file) => [file.path, file.conflict])).toEqual([
      ['owned.txt', null],
      ['created.txt', null],
      ['script.sh', null],
    ]);
    expect(preview.files[0]?.before).toBe('before\n');
    expect(preview.files[1]?.before).toBeNull();
    expect(preview.files[2]?.before).toBe('#!/bin/sh\necho hi\n');
    expect(preview.files[2]?.after).toBeNull();
    expect(preview.files[2]?.beforeMode).toBe(0o755);

    const request = {
      ...f.identity,
      revision: preview.revision,
      requestKey: crypto.randomUUID(),
    };
    const previousUmask = process.umask(0o077);
    const receipt = await f.service.revert(request).finally(() => {
      process.umask(previousUmask);
    });

    expect(receipt.coverage).toBe(AGENT_FILE_CHECKPOINT_COVERAGE);
    expect(receipt.coverageNote).toContain('shell commands');
    expect(receipt.restored).toEqual(['owned.txt', 'created.txt', 'script.sh']);
    expect(await readFile(path.join(f.root, 'owned.txt'), 'utf8')).toBe('before\n');
    await expect(readFile(path.join(f.root, 'created.txt'), 'utf8')).rejects.toThrow();
    expect(await readFile(path.join(f.root, 'script.sh'), 'utf8')).toBe(
      '#!/bin/sh\necho hi\n',
    );
    expect((await stat(path.join(f.root, 'script.sh'))).mode & 0o777).toBe(0o755);
    expect(await readFile(path.join(f.root, 'personal.txt'), 'utf8')).toBe('untouched');
    expect(await readGitIndexHash(path.join(f.root, '.git/index'))).toBe(indexBefore);
    expect(await readFile(path.join(receipt.recoveryDirectory, '0.held'), 'utf8')).toBe(
      'after\n',
    );

    // Idempotent retry across restart returns the exact receipt without touching later human edits.
    await f.restart();
    await writeFile(path.join(f.root, 'owned.txt'), 'later human edit');
    expect(await f.service.revert(request)).toEqual(receipt);
    expect(await readFile(path.join(f.root, 'owned.txt'), 'utf8')).toBe(
      'later human edit',
    );

    await expectCheckpointError(
      f.service.revert({ ...request, runId: 'other-run' }),
      'IDEMPOTENCY_CONFLICT',
    );
  });

  test('refuses revert naming the file when a human or shell command edited it after the agent, or when staged, untracked, or hardlinked', async () => {
    const f = await makeFixture();
    await f.write('owned.txt', 'agent version');
    const preview = await f.service.preview(f.identity);

    // Human edits the file after the agent.
    await writeFile(path.join(f.root, 'owned.txt'), 'human edit');
    await expectCheckpointError(
      f.service.revert({
        ...f.identity,
        revision: preview.revision,
        requestKey: crypto.randomUUID(),
      }),
      'STALE_PREVIEW',
    );

    const conflictPreview = await f.service.preview(f.identity);
    expect(conflictPreview.files[0]?.conflict?.code).toBe('modified_after_agent');
    expect(conflictPreview.files[0]?.conflict?.path).toBe('owned.txt');
    expect(conflictPreview.files[0]?.conflict?.message).toContain('owned.txt');
    const conflictErr = await expectCheckpointError(
      f.service.revert({
        ...f.identity,
        revision: conflictPreview.revision,
        requestKey: crypto.randomUUID(),
      }),
      'CONFLICT',
      'owned.txt',
    );
    expect(conflictErr.paths).toEqual(['owned.txt']);

    // Staged file is refused and named.
    await writeFile(path.join(f.root, 'owned.txt'), 'agent version');
    await runGit(f.root, 'add', 'owned.txt');
    const stagedPreview = await f.service.preview(f.identity);
    expect(stagedPreview.files[0]?.conflict?.code).toBe('staged');
    const stagedErr = await expectCheckpointError(
      f.service.revert({
        ...f.identity,
        revision: stagedPreview.revision,
        requestKey: crypto.randomUUID(),
      }),
      'CONFLICT',
      'owned.txt',
    );
    expect(stagedErr.paths).toEqual(['owned.txt']);

    // Pre-existing untracked file is flagged as conflict.
    await writeFile(path.join(f.root, 'existing.txt'), 'user file');
    await f.write('existing.txt', 'agent changed it');
    const untrackedPreview = await f.service.preview(f.identity);
    expect(
      untrackedPreview.files.find((entry) => entry.path === 'existing.txt')?.conflict
        ?.code,
    ).toBe('preexisting_untracked');

    // Hardlinked file fails closed.
    await link(path.join(f.root, 'existing.txt'), path.join(f.root, 'alias.txt'));
    await expectCheckpointError(f.service.preview(f.identity), 'UNSUPPORTED_FILE');
  });

  test('shell-command edits outside checkpoints are not tracked and are disclosed in coverage', async () => {
    const f = await makeFixture();
    await runNativeCommand({
      executable: 'sh',
      args: ['-c', 'echo "from shell" > shell-created.txt'],
      cwd: f.root,
      envPolicy: 'ambient',
      timeoutMs: 5_000,
    });
    const preview = await f.service.preview(f.identity);
    expect(preview.files).toEqual([]);
    expect(preview.coverage).toBe('write_file/edit_file');
    expect(preview.coverageNote).toContain('shell commands');
    await expectCheckpointError(
      f.service.revert({
        ...f.identity,
        revision: preview.revision,
        requestKey: crypto.randomUUID(),
      }),
      'NOTHING_TO_REVERT',
    );
  });

  test('enforces authorizePath, limits, and symlink redirection refusals', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'sk-checkpoint-policy-'));
    const recoveryRoot = await mkdtemp(path.join(tmpdir(), 'sk-checkpoint-policy-rec-'));
    cleanup.push(async () => {
      await rm(root, { recursive: true, force: true });
      await rm(recoveryRoot, { recursive: true, force: true });
    });
    const denied = createAgentFileCheckpoints({
      store: createMemoryFileCheckpointStore(),
      recoveryRoot,
      authorizePath: ({ path: candidate }) => candidate !== 'secrets',
      limits: { maxWritesPerRun: 1, maxFileBytes: 10, maxRunBytes: 200 },
    });
    cleanup.push(() => denied.close());
    const identity = { conversationId: 'conv-policy', runId: 'run-policy' };

    await writeFile(path.join(root, 'ok.txt'), 'a');
    await expectCheckpointError(
      denied
        .writer(identity, root)
        .write(path.join(root, 'secrets/key.txt'), 'x', () => Promise.resolve()),
      'PATH_REFUSED',
      'secrets/key.txt',
    );
    await expectCheckpointError(
      denied
        .writer(identity, root)
        .write(path.join(root, 'ok.txt'), '0123456789012345', () => Promise.resolve()),
      'BUDGET_EXCEEDED',
    );

    await denied
      .writer(identity, root)
      .write(path.join(root, 'ok.txt'), 'b', () =>
        writeFile(path.join(root, 'ok.txt'), 'b'),
      );
    await expectCheckpointError(
      denied
        .writer(identity, root)
        .write(path.join(root, 'ok.txt'), 'c', () =>
          writeFile(path.join(root, 'ok.txt'), 'c'),
        ),
      'BUDGET_EXCEEDED',
    );

    // Symlinked target is refused on preview.
    await unlink(path.join(root, 'ok.txt'));
    await writeFile(path.join(root, 'other.txt'), 'b');
    await symlink(path.join(root, 'other.txt'), path.join(root, 'ok.txt'));
    await expectCheckpointError(denied.preview(identity), 'UNSUPPORTED_FILE');
  });

  test('real process death at every revert boundary recovers the request and its own git lock', async () => {
    const entryUrl = new URL(
      '../src/entrypoints/agent-runtime/coding-tools.ts',
      import.meta.url,
    ).pathname;
    for (const phase of ['prepared', 'withdrawn', 'published', 'applied'] as const) {
      const f = await makeFixture();
      await f.write('owned.txt', 'agent');
      const preview = await f.service.preview(f.identity);
      const request = {
        ...f.identity,
        revision: preview.revision,
        requestKey: crypto.randomUUID(),
      };
      const script = `
        import { Database } from 'bun:sqlite';
        import { createAgentFileCheckpoints } from ${JSON.stringify(entryUrl)};
        const db = new Database(${JSON.stringify(f.dbPath)}, { create: true });
        const store = {
          listWrites: (id) => db.query('SELECT payload FROM file_writes WHERE conversation_id = ? AND run_id = ? ORDER BY seq').all(id.conversationId, id.runId).map((r) => JSON.parse(r.payload)),
          putWrite: (w) => db.query('INSERT INTO file_writes(id, conversation_id, run_id, payload) VALUES(?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload').run(w.id, w.conversationId, w.runId, JSON.stringify(w)),
          getRevert: (k) => { const r = db.query('SELECT payload FROM file_reverts WHERE request_key = ?').get(k); return r ? JSON.parse(r.payload) : undefined; },
          putRevert: (j) => db.query('INSERT INTO file_reverts(request_key, payload) VALUES(?, ?) ON CONFLICT(request_key) DO UPDATE SET payload = excluded.payload').run(j.requestKey, JSON.stringify(j)),
          close: () => db.close(),
        };
        const service = createAgentFileCheckpoints({
          store,
          recoveryRoot: ${JSON.stringify(f.recoveryRoot)},
          observe: (p) => { if (p === ${JSON.stringify(phase)}) process.kill(process.pid, 'SIGKILL'); },
        });
        await service.revert(${JSON.stringify(request)});
      `;
      const child = Bun.spawn([process.execPath, '-e', script], {
        stdout: 'pipe',
        stderr: 'pipe',
      });
      trackProcess(child.pid);
      expect(await child.exited).not.toBe(0);
      expect(await Bun.file(path.join(f.root, '.git/index.lock')).exists()).toBe(true);
      await f.restart();
      const receipt = await f.service.revert(request);
      expect(receipt.restored).toEqual(['owned.txt']);
      expect(await readFile(path.join(f.root, 'owned.txt'), 'utf8')).toBe('before\n');
      expect(await Bun.file(path.join(f.root, '.git/index.lock')).exists()).toBe(false);
    }
  }, 20_000);

  test('a concurrent target appearing after withdrawal is preserved and a partial restore image is rebuilt', async () => {
    const f = await makeFixture();
    await f.write('owned.txt', 'agent');
    const preview = await f.service.preview(f.identity);
    const request = {
      ...f.identity,
      revision: preview.revision,
      requestKey: crypto.randomUUID(),
    };
    const contender = createAgentFileCheckpoints({
      store: createTestSqliteStore(f.dbPath),
      recoveryRoot: f.recoveryRoot,
      observe: async (phase) => {
        if (phase === 'withdrawn') {
          await writeFile(path.join(f.root, 'owned.txt'), 'concurrent owner');
        }
      },
    });
    try {
      await expectCheckpointError(contender.revert(request), 'CONFLICT', 'owned.txt');
      expect(await readFile(path.join(f.root, 'owned.txt'), 'utf8')).toBe(
        'concurrent owner',
      );
      expect(
        await readFile(path.join(f.recoveryRoot, request.requestKey, '0.held'), 'utf8'),
      ).toBe('agent');
    } finally {
      await contender.close();
    }

    // Partial restore image left on disk is replaced cleanly.
    const f2 = await makeFixture();
    await f2.write('owned.txt', 'agent');
    const preview2 = await f2.service.preview(f2.identity);
    const request2 = {
      ...f2.identity,
      revision: preview2.revision,
      requestKey: crypto.randomUUID(),
    };
    const partialCrash = createAgentFileCheckpoints({
      store: createTestSqliteStore(f2.dbPath),
      recoveryRoot: f2.recoveryRoot,
      observe: async (phase) => {
        if (phase === 'withdrawn') {
          await writeFile(
            path.join(f2.recoveryRoot, request2.requestKey, '0.held.restore'),
            'partial-corrupt',
          );
          throw new Error('simulated crash with partial restore');
        }
      },
    });
    try {
      await expect(partialCrash.revert(request2)).rejects.toThrow('partial restore');
    } finally {
      await partialCrash.close();
    }
    await f2.restart();
    await f2.service.revert(request2);
    expect(await readFile(path.join(f2.root, 'owned.txt'), 'utf8')).toBe('before\n');
  });

  test('graceful close drains in-flight writes and refuses new operations; staged path stops partial revert retry', async () => {
    const f = await makeFixture();
    const admitted = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const inflight = f.service
      .writer(f.identity, f.root)
      .write(path.join(f.root, 'owned.txt'), 'agent', async () => {
        admitted.resolve();
        await finish.promise;
        await writeFile(path.join(f.root, 'owned.txt'), 'agent');
      });
    await admitted.promise;
    let closed = false;
    const closing = f.service.close().then(() => {
      closed = true;
    });
    await expectCheckpointError(f.service.preview(f.identity), 'CLOSING');
    expect(closed).toBe(false);
    finish.resolve();
    await inflight;
    await closing;
    expect(closed).toBe(true);
    await f.restart();
    expect((await f.service.preview(f.identity)).files[0]?.after).toBe('agent');

    // Partial revert retry refuses if remaining file was staged in the meantime.
    const f2 = await makeFixture();
    await writeFile(path.join(f2.root, 'second.txt'), 'second before');
    await runGit(f2.root, 'add', 'second.txt');
    await runGit(
      f2.root,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.com',
      'commit',
      '-qm',
      'second baseline',
    );
    await f2.write('owned.txt', 'first agent');
    await f2.write('second.txt', 'second agent');
    const preview2 = await f2.service.preview(f2.identity);
    const request2 = {
      ...f2.identity,
      revision: preview2.revision,
      requestKey: crypto.randomUUID(),
    };
    const interrupting = createAgentFileCheckpoints({
      store: createTestSqliteStore(f2.dbPath),
      recoveryRoot: f2.recoveryRoot,
      observe: (phase, filePath) => {
        if (phase === 'applied' && filePath === 'owned.txt') {
          throw new Error('interrupt after first file');
        }
      },
    });
    try {
      await expect(interrupting.revert(request2)).rejects.toThrow('interrupt');
    } finally {
      await interrupting.close();
    }
    await runGit(f2.root, 'add', 'second.txt');
    const indexBefore = await readGitIndexHash(path.join(f2.root, '.git/index'));
    await f2.restart();
    await expectCheckpointError(f2.service.revert(request2), 'CONFLICT', 'second.txt');
    expect(await readGitIndexHash(path.join(f2.root, '.git/index'))).toBe(indexBefore);
    expect(await readFile(path.join(f2.root, 'second.txt'), 'utf8')).toBe('second agent');
    expect(await readFile(path.join(f2.root, 'owned.txt'), 'utf8')).toBe('before\n');
  });

  test('resolves absolute targets through a symlinked workspace root while refusing internal symlinks and escapes', async () => {
    const f = await makeFixture();
    const realRoot = await realpath(f.root);
    const linkParent = await mkdtemp(path.join(tmpdir(), 'sk-checkpoint-link-parent-'));
    const outsideDir = await mkdtemp(path.join(tmpdir(), 'sk-checkpoint-outside-'));
    cleanup.push(async () => {
      await rm(linkParent, { recursive: true, force: true });
      await rm(outsideDir, { recursive: true, force: true });
    });

    // Reproduce macOS /var -> /private/var by pointing a symlinked root at the real workspace.
    const linkRoot = path.join(linkParent, 'var-workspace');
    await symlink(realRoot, linkRoot);

    // 1. Writer initialized with symlinked root accepts absolute targets through that symlinked root,
    //    including new files inside not-yet-created subdirectories.
    const linkedTarget = path.join(linkRoot, 'owned.txt');
    await f.service
      .writer(f.identity, linkRoot)
      .write(linkedTarget, 'edited via symlink root\n', () =>
        writeFile(linkedTarget, 'edited via symlink root\n'),
      );
    const nestedTarget = path.join(linkRoot, 'nested/deep/created.txt');
    await f.service
      .writer(f.identity, linkRoot)
      .write(nestedTarget, 'created via symlink root\n', async () => {
        await mkdir(path.dirname(nestedTarget), { recursive: true });
        await writeFile(nestedTarget, 'created via symlink root\n');
      });

    const preview = await f.service.preview(f.identity);
    expect(preview.files.map((entry) => entry.path)).toEqual([
      'owned.txt',
      'nested/deep/created.txt',
    ]);
    const receipt = await f.service.revert({
      ...f.identity,
      revision: preview.revision,
      requestKey: crypto.randomUUID(),
    });
    expect(receipt.restored).toEqual(['owned.txt', 'nested/deep/created.txt']);
    expect(await readFile(path.join(realRoot, 'owned.txt'), 'utf8')).toBe('before\n');
    await expect(
      readFile(path.join(realRoot, 'nested/deep/created.txt'), 'utf8'),
    ).rejects.toThrow();

    // 2. Mixed canonical root + symlink-prefixed absolute target also resolves inside the workspace.
    const mixedIdentity = {
      conversationId: f.identity.conversationId,
      runId: 'run-mixed',
    };
    await f.service
      .writer(mixedIdentity, realRoot)
      .write(path.join(linkRoot, 'owned.txt'), 'mixed-edit\n', () =>
        writeFile(path.join(realRoot, 'owned.txt'), 'mixed-edit\n'),
      );
    const mixedPreview = await f.service.preview(mixedIdentity);
    expect(mixedPreview.files.map((entry) => entry.path)).toEqual(['owned.txt']);
    await f.service.revert({
      ...mixedIdentity,
      revision: mixedPreview.revision,
      requestKey: crypto.randomUUID(),
    });
    expect(await readFile(path.join(realRoot, 'owned.txt'), 'utf8')).toBe('before\n');

    // 3. writeHooks compose cleanly with createAgentCodingTools rooted at the symlinked workspace.
    const hookIdentity = {
      conversationId: f.identity.conversationId,
      runId: 'run-hooks',
    };
    const tools = createAgentCodingTools({
      root: linkRoot,
      authorize: () => true,
      writeHooks: f.service.writeHooks(hookIdentity, linkRoot),
    });
    const writeTool = tools.find((tool) => tool.name === 'write_file');
    if (!writeTool) throw new Error('write_file tool not found');
    await writeTool.handler({
      params: undefined,
      input: {
        path: 'hook-file.txt',
        content: 'written through hooks\n',
        overwrite: false,
      },
    });
    const hookPreview = await f.service.preview(hookIdentity);
    expect(hookPreview.files.map((entry) => entry.path)).toEqual(['hook-file.txt']);
    await f.service.revert({
      ...hookIdentity,
      revision: hookPreview.revision,
      requestKey: crypto.randomUUID(),
    });
    await expect(
      readFile(path.join(realRoot, 'hook-file.txt'), 'utf8'),
    ).rejects.toThrow();

    // Negative controls: real escapes and symlinks INSIDE the workspace are still refused.
    await expectCheckpointError(
      f.service
        .writer(f.identity, linkRoot)
        .write(path.join(outsideDir, 'escape.txt'), 'bad', () => Promise.resolve()),
      'PATH_REFUSED',
    );
    await symlink(outsideDir, path.join(realRoot, 'escape-dir'));
    await expectCheckpointError(
      f.service
        .writer(f.identity, linkRoot)
        .write(path.join(linkRoot, 'escape-dir/secret.txt'), 'bad', () =>
          Promise.resolve(),
        ),
      'PATH_REFUSED',
    );
    await mkdir(path.join(realRoot, 'real-sub'), { recursive: true });
    await symlink(path.join(realRoot, 'real-sub'), path.join(realRoot, 'inner-link'));
    await expectCheckpointError(
      f.service
        .writer(f.identity, linkRoot)
        .write(path.join(linkRoot, 'inner-link/file.txt'), 'bad', () =>
          Promise.resolve(),
        ),
      'PATH_REFUSED',
    );
  });
});
