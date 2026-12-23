import { expect, test } from 'bun:test';
import { type FSWatcher, watch } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { watchWorktreeInputs, worktreeInputGeneration } from './gate-input-generation';

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'gate-input-controls-'));
  await mkdir(join(root, 'source'));
  await writeFile(join(root, 'source/a.ts'), 'original');
  await writeFile(join(root, '.gitignore'), 'ignored/\n');
  const child = Bun.spawn(['git', 'init', '--quiet'], { cwd: root });
  expect(await child.exited).toBe(0);
  return root;
}

test('partial watcher setup refusal closes every acquired watcher', async () => {
  const root = await fixture();
  const acquired: FSWatcher[] = [];
  let closed = 0;
  const watcherClosed = Promise.withResolvers<void>();
  try {
    await expect(
      watchWorktreeInputs(root, (path, listener) => {
        if (acquired.length === 1) throw new Error('controlled setup refusal');
        const watcher = watch(path, listener);
        watcher.on('close', () => {
          closed += 1;
          watcherClosed.resolve();
        });
        acquired.push(watcher);
        return watcher;
      }),
    ).rejects.toThrow('controlled setup refusal');
    await watcherClosed.promise;
    expect(acquired).toHaveLength(1);
    expect(closed).toBe(1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('asynchronous watcher error refuses reusable evidence; stable negative control remains clean', async () => {
  const root = await fixture();
  try {
    const stable = await watchWorktreeInputs(root);
    expect(await stable.finish()).toBeUndefined();
    const acquired: FSWatcher[] = [];
    const guard = await watchWorktreeInputs(root, (path, listener) => {
      const watcher = watch(path, listener);
      acquired.push(watcher);
      return watcher;
    });
    acquired[0]?.emit('error', new Error('controlled watcher refusal'));
    expect(await guard.finish()).toBe('./*');
    expect(await guard.finish()).toBe('./*');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a change during the watch is named, so a refused memo says what to look at', async () => {
  const root = await fixture();
  try {
    const seen = Promise.withResolvers<void>();
    const guard = await watchWorktreeInputs(root, (path, listener) =>
      watch(path, (event, filename) => {
        listener(event, filename);
        seen.resolve();
      }),
    );
    await writeFile(join(root, 'tracked.txt'), 'changed');
    await seen.promise;
    expect(await guard.finish()).toBe('tracked.txt');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('symlink generations include ignored target changes, restoration, replacement and dangling identity', async () => {
  const root = await fixture();
  try {
    await mkdir(join(root, 'ignored'));
    const target = join(root, 'ignored/payload');
    await writeFile(target, 'original');
    const link = join(root, 'source/link');
    await symlink(target, link);
    const initial = await worktreeInputGeneration(root);
    expect(await worktreeInputGeneration(root)).toBe(initial);
    await writeFile(target, 'different');
    const drift = await worktreeInputGeneration(root);
    expect(drift).not.toBe(initial);
    await writeFile(target, 'original');
    const restored = await worktreeInputGeneration(root);
    expect(restored).not.toBe(initial);
    await unlink(link);
    await symlink(target, link);
    expect(await worktreeInputGeneration(root)).not.toBe(restored);
    await unlink(target);
    const dangling = await worktreeInputGeneration(root);
    expect(dangling).not.toBe(restored);
    expect(await worktreeInputGeneration(root)).toBe(dangling);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('watcher treats a deleted ignored directory as ignored while still catching absent non-ignored files and regular files matching a dir-only rule', async () => {
  const root = await fixture();
  try {
    // 1. Absent directory matched by `ignored/` in .gitignore (TOCTOU during `rm -rf dist`).
    let rootListener:
      | ((event: string, filename: string | Buffer | null) => void)
      | undefined;
    const ignoredGuard = await watchWorktreeInputs(root, (path, listener) => {
      if (path === root) rootListener = listener;
      return watch(path, listener);
    });
    rootListener?.('rename', 'ignored');
    expect(await ignoredGuard.finish()).toBeUndefined();

    // 2. Negative control: absent path NOT matched by `.gitignore` still refuses.
    let transientListener:
      | ((event: string, filename: string | Buffer | null) => void)
      | undefined;
    const transientGuard = await watchWorktreeInputs(root, (path, listener) => {
      if (path === root) transientListener = listener;
      return watch(path, listener);
    });
    transientListener?.('rename', 'transient.txt');
    expect(await transientGuard.finish()).toBe('transient.txt');

    // 3. Negative control: an existing regular file named `ignored` does not match `ignored/`.
    await writeFile(join(root, 'ignored'), 'regular file');
    let fileListener:
      | ((event: string, filename: string | Buffer | null) => void)
      | undefined;
    const fileGuard = await watchWorktreeInputs(root, (path, listener) => {
      if (path === root) fileListener = listener;
      return watch(path, listener);
    });
    fileListener?.('rename', 'ignored');
    expect(await fileGuard.finish()).toBe('ignored');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
