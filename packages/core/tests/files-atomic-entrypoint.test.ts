/**
 * What an import brings: `stitchkit/files/atomic` replaces a file and loads nothing else, and a server on
 * Bun does not load the HTTP client of Node, which only a pinned outgoing request needs.
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as files from '../src/entrypoints/files';
import * as atomic from '../src/entrypoints/files/atomic';
import { loadedBy } from './support/loaded-by';

describe('stitchkit/files/atomic', () => {
  test('loads three modules of Node and no package', () => {
    expect(loadedBy('entrypoints/files/atomic.ts').packages).toEqual([
      'node:fs',
      'node:fs/promises',
      'node:path',
    ]);
    expect(loadedBy('entrypoints/files.ts').packages).toContain('zod');
  });

  test('is the one writer of stitchkit/files', async () => {
    for (const [name, value] of Object.entries(atomic))
      expect(Object.entries(files)).toContainEqual([name, value]);
    const root = mkdtempSync(join(tmpdir(), 'sk-atomic-'));
    try {
      await atomic.writeFileAtomic(join(root, 'a'), 'one');
      expect(readFileSync(join(root, 'a'), 'utf8')).toBe('one');
    } finally {
      rmSync(root, { recursive: true });
    }
  });
});

test('a server loads no HTTP client, no resolver and no decompression of Node', () => {
  const { packages } = loadedBy('entrypoints/server.ts');
  expect(packages).toContain('zod');
  for (const name of [
    'node:http',
    'node:https',
    'node:zlib',
    'node:net',
    'node:dns/promises',
  ])
    expect(packages).not.toContain(name);
});
