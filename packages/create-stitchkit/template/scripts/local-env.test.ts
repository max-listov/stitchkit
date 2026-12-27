import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureLocalEnvironment } from './local-env';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'app-env-'));
});
afterEach(() => rm(root, { recursive: true, force: true }));

test('.env is written from the example once, and a developer’s own values survive', async () => {
  await writeFile(join(root, '.env.example'), 'LOG_FORMAT=pretty\n');
  ensureLocalEnvironment(root);
  expect(await readFile(join(root, '.env'), 'utf8')).toBe('LOG_FORMAT=pretty\n');

  await writeFile(join(root, '.env'), 'LOG_FORMAT=json\n');
  ensureLocalEnvironment(root);
  expect(await readFile(join(root, '.env'), 'utf8')).toBe('LOG_FORMAT=json\n');
});

test('the source tree of the starter keeps the example under its own name', async () => {
  await writeFile(join(root, '_env.example'), 'LOG_FORMAT=pretty\n');
  ensureLocalEnvironment(root);
  expect(await readFile(join(root, '.env'), 'utf8')).toBe('LOG_FORMAT=pretty\n');
});
