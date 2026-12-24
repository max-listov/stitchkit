import { afterEach, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const hook = join(import.meta.dir, '../.githooks/pre-push');
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test('the checks of a push do not get the repository of a linked worktree from git', () => {
  const root = mkdtempSync(join(tmpdir(), 'sk-pre-push-'));
  roots.push(root);
  // Stands in for `bun`: a check that makes a repository of its own, as the tests do.
  const bun = join(root, 'bun');
  const made = join(root, 'made');
  writeFileSync(
    bun,
    `#!/bin/sh\ngit init -q '${made}' && cd '${made}' && git config user.name stranger\n`,
  );
  chmodSync(bun, 0o755);
  const repository = join(root, 'repository.git');
  const { GIT_DIR: _dir, GIT_INDEX_FILE: _index, ...env } = process.env;
  expect(spawnSync('git', ['init', '-q', '--bare', repository], { env }).status).toBe(0);
  const config = readFileSync(join(repository, 'config'), 'utf8');
  const pushed = spawnSync('sh', [hook], {
    cwd: root,
    encoding: 'utf8',
    env: { ...env, PATH: `${root}:${env.PATH}`, GIT_DIR: repository },
  });
  expect(pushed.stderr).toBe('');
  expect(pushed.status).toBe(0);
  expect(readFileSync(join(repository, 'config'), 'utf8')).toBe(config);
  expect(readFileSync(join(made, '.git', 'config'), 'utf8')).toContain('stranger');
});
