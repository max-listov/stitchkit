/**
 * Guard: every relative Markdown link and `#anchor` across public docs, ADRs,
 * and changelogs resolves, and every named `import` from `stitchkit*` in live
 * guide/API/README code blocks exists in `public-surface.json`.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  auditDocsLinksAndImports,
  collectMarkdownAnchors,
  githubHeadingSlug,
  listRepositoryDocFiles,
  loadPublicSurface,
} from './docs-links-and-imports';

const REPO_ROOT = resolve(import.meta.dir, '..');
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sk-docs-gate-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('public documentation links, anchors, and guide imports', () => {
  test('every relative link, anchor, and live guide/API/README stitchkit import in this repository is valid', () => {
    const surface = loadPublicSurface(REPO_ROOT);
    const files = listRepositoryDocFiles(REPO_ROOT);
    expect(files.length).toBeGreaterThan(100);

    const result = auditDocsLinksAndImports({ rootDir: REPO_ROOT, files, surface });
    expect(result.linkFindings).toEqual([]);
    expect(result.importFindings).toEqual([]);
  });

  test('negative control: catches missing files, broken anchors, unknown entrypoints, and unknown exports while accepting GFM underscore anchors and promoted Unreleased migrations', () => {
    const root = makeTempDir();
    mkdirSync(join(root, 'docs/guide'), { recursive: true });
    writeFileSync(
      join(root, 'UPGRADING.md'),
      [
        '# Upgrading',
        '',
        '## Unreleased migration: serialized-pg-adapter',
        '',
        '### unknown operation keeps the not_found wire code',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(root, 'docs/guide/good.md'),
      [
        '# Good guide',
        '',
        'See [ok anchor](../../UPGRADING.md#unknown-operation-keeps-the-not_found-wire-code),',
        '[promoted anchor](../../UPGRADING.md#serialized-pg-adapter), and [self](#good-guide).',
        '',
        '```ts',
        "import { createHandler, type FetchHandler } from 'stitchkit/server';",
        '```',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(root, 'docs/guide/broken.md'),
      [
        '# Broken guide',
        '',
        'Bad [file](./does-not-exist.md), bad [anchor](../../UPGRADING.md#no-such-heading),',
        'and bad [self](#missing-self-anchor).',
        '',
        '```ts',
        "import { createHandler, GhostExport } from 'stitchkit/server';",
        "import { anything } from 'stitchkit/nonexistent-entry';",
        '```',
        '',
      ].join('\n'),
    );

    const surface = { 'stitchkit/server': ['createHandler', 'FetchHandler'] };
    const clean = auditDocsLinksAndImports({
      rootDir: root,
      files: ['UPGRADING.md', 'docs/guide/good.md'],
      surface,
    });
    expect(clean.linkFindings).toEqual([]);
    expect(clean.importFindings).toEqual([]);

    const broken = auditDocsLinksAndImports({
      rootDir: root,
      files: ['docs/guide/broken.md'],
      surface,
    });
    expect(broken.linkFindings).toEqual([
      {
        file: 'docs/guide/broken.md',
        line: 3,
        kind: 'missing-target',
        target: './does-not-exist.md',
      },
      {
        file: 'docs/guide/broken.md',
        line: 3,
        kind: 'broken-anchor',
        target: '../../UPGRADING.md#no-such-heading',
      },
      {
        file: 'docs/guide/broken.md',
        line: 4,
        kind: 'broken-anchor',
        target: '#missing-self-anchor',
      },
    ]);
    expect(broken.importFindings).toEqual([
      {
        file: 'docs/guide/broken.md',
        line: 7,
        kind: 'unknown-export',
        entrypoint: 'stitchkit/server',
        symbol: 'GhostExport',
      },
      {
        file: 'docs/guide/broken.md',
        line: 8,
        kind: 'unknown-entrypoint',
        entrypoint: 'stitchkit/nonexistent-entry',
      },
    ]);

    expect(githubHeadingSlug('unknown operation keeps the not_found wire code')).toBe(
      'unknown-operation-keeps-the-not_found-wire-code',
    );
    expect(collectMarkdownAnchors('## Dup\n## Dup\n')).toEqual(new Set(['dup', 'dup-1']));
  });
});
