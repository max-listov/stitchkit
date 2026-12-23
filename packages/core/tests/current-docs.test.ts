import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { Glob } from 'bun';
import { z } from 'zod';
// @ts-expect-error — plain ESM matrix shared by the consumer lane and tests.
import { OPTIONAL_PEER_MATRIX as RAW_OPTIONAL_PEER_MATRIX } from '../scripts/consumer-lane/optional-peer-matrix.mjs';

const OptionalPeerMatrixSchema = z.array(
  z.looseObject({
    subpath: z.string(),
    runtimePeers: z.array(z.string()),
  }),
);
const OPTIONAL_PEER_MATRIX = OptionalPeerMatrixSchema.parse(RAW_OPTIONAL_PEER_MATRIX);

function subpathToEntrypoint(subpath: string): string {
  return subpath === '.' ? 'stitchkit' : `stitchkit/${subpath.slice(2)}`;
}

function runtimeEntrypointsForPeer(peer: string): string[] {
  return [
    ...new Set(
      OPTIONAL_PEER_MATRIX.filter((entry) => entry.runtimePeers.includes(peer)).map(
        (entry) => subpathToEntrypoint(entry.subpath),
      ),
    ),
  ].sort();
}

function extractMarkdownSection(
  markdown: string,
  heading: string,
  boundaryPrefix: string,
): string {
  const start = markdown.indexOf(heading);
  if (start < 0) throw new Error(`Missing heading: ${heading}`);
  const after = markdown.slice(start);
  const nextBoundary = after.indexOf(`\n${boundaryPrefix}`, heading.length);
  return nextBoundary < 0 ? after : after.slice(0, nextBoundary);
}

function missingBacktickedTokens(section: string, expected: readonly string[]): string[] {
  return expected.filter((token) => !section.includes(`\`${token}\``));
}

const root = join(import.meta.dir, '../../..');
const currentFiles = [
  'README.md',
  'packages/core/README.md',
  'packages/create-stitchkit/README.md',
  'packages/create-stitchkit/template/README.md',
  'skills/stitchkit/SKILL.md',
];
const currentDirectories = [
  'docs/api',
  'docs/guide',
  'packages/create-stitchkit/template/docs',
];

/**
 * The named files fail loudly on their own — `readFileSync` throws when one
 * moves. The globbed directories do not: a renamed `docs/guide` yields nothing,
 * every caller below sees a shorter list, and each reports an empty offender
 * array, which is indistinguishable from documentation that is simply clean.
 * So a directory contributing nothing is an error here rather than a silently
 * narrower scan — a check that quietly switches itself off has stopped being a
 * check.
 */
function currentDocumentation(): Array<{ path: string; source: string }> {
  const paths = [...currentFiles];
  const glob = new Glob('**/*.md');
  for (const directory of currentDirectories) {
    let found = 0;
    for (const file of glob.scanSync({ cwd: join(root, directory), absolute: true })) {
      const path = relative(root, file);
      found += 1;
      if (path === 'docs/guide/upgrading.md') continue;
      paths.push(path);
    }
    if (found === 0) throw new Error(`${directory} contributed no documentation to scan`);
  }
  return paths.map((path) => ({ path, source: readFileSync(join(root, path), 'utf8') }));
}

describe('current-facing documentation', () => {
  test('contains no removed split-ownership server lifecycle snippets', () => {
    const removedPatterns = [
      /rawRoutes:\s*\[\s*socket\.route\s*\]/,
      /socket:\s*socket\.route/,
      /server\.stop\(\)/,
      /await\s+socket\.io\.close\(\)/,
      /handle\.close\(\)/,
    ];
    const offenders: string[] = [];
    for (const document of currentDocumentation()) {
      if (removedPatterns.some((pattern) => pattern.test(document.source))) {
        offenders.push(document.path);
      }
    }
    expect(offenders).toEqual([]);
  });

  test('does not publish a hardcoded test count', () => {
    const offenders = currentDocumentation()
      .filter((document) => /\b\d[\d,]* tests?\b/i.test(document.source))
      .map((document) => document.path);
    expect(offenders).toEqual([]);
  });
});

/**
 * The package README is a MIRROR of the root one, and mirrors get checked.
 *
 * `prepack` copies the root README into the package on every publish, so the
 * checked-in copy is generated content that happens to be tracked — and unlike
 * its two siblings from the same `prepack` (`llms.txt`, `llms-full.txt`, both
 * gitignored) nothing noticed when it drifted. CI compares only the PACKED copy,
 * which is produced from the root moments earlier and therefore always agrees;
 * the tracked one could sit stale indefinitely.
 */
test('the package README mirrors the root one byte for byte', () => {
  const source = readFileSync(join(root, 'README.md'), 'utf8');
  const mirrored = readFileSync(join(root, 'packages/core/README.md'), 'utf8');
  expect(mirrored).toBe(source);
});

describe('optional peer migration documentation', () => {
  const aiEntrypoints = runtimeEntrypointsForPeer('ai');

  test('0.134.0 peer-free upgrade guide names every ai-requiring entrypoint from OPTIONAL_PEER_MATRIX and its direct replacements', () => {
    expect(aiEntrypoints).toEqual([
      'stitchkit/agent-runtime/ai-sdk',
      'stitchkit/tools/agent',
    ]);
    // Mutation control: omitting an ai-requiring entrypoint must be caught explicitly.
    expect(
      missingBacktickedTokens(
        'Remove `ai` if nothing uses `stitchkit/agent-runtime/ai-sdk`.',
        aiEntrypoints,
      ),
    ).toEqual(['stitchkit/tools/agent']);

    const upgrading = readFileSync(join(root, 'docs/guide/upgrading.md'), 'utf8');
    const release0134 = extractMarkdownSection(
      upgrading,
      '## Released migration: 0.134.0',
      '## ',
    );
    const step2 = extractMarkdownSection(
      release0134,
      '#### Step 2 — Full peer-free migration',
      '### ',
    );
    expect(missingBacktickedTokens(step2, aiEntrypoints)).toEqual([]);
    expect(
      missingBacktickedTokens(step2, [
        'stitchkit/tools/mcp',
        'stitchkit/tools',
        'stitchkit/cli',
      ]),
    ).toEqual([]);
    expect(step2).toContain('ADR 0284');
  });

  test('getting-started, reference and cli guide align with stitchkit/tools/toolkit MCP-only peer boundary', () => {
    const gettingStarted = readFileSync(
      join(root, 'docs/guide/getting-started.md'),
      'utf8',
    );
    const mcpInstallLine = gettingStarted
      .split('\n')
      .find((line) => line.startsWith('bun add @modelcontextprotocol/server@'));
    expect(mcpInstallLine).toBeDefined();
    expect(mcpInstallLine ?? '').toContain('stitchkit/tools/mcp');
    expect(mcpInstallLine ?? '').toContain('stitchkit/tools/toolkit');

    const aiInstallLine = gettingStarted
      .split('\n')
      .find((line) => line.startsWith('bun add ai@'));
    expect(aiInstallLine).toBeDefined();
    for (const entrypoint of aiEntrypoints) {
      expect(aiInstallLine ?? '').toContain(entrypoint);
    }
    expect(aiInstallLine ?? '').not.toContain('stitchkit/tools/toolkit');

    const reference = readFileSync(join(root, 'docs/api/reference.md'), 'utf8');
    const toolsRef = extractMarkdownSection(reference, '## `stitchkit/tools`', '## ');
    expect(toolsRef).toContain('ADR 0338');
    expect(toolsRef).not.toContain(
      '[`stitchkit/tools/toolkit`](#stitchkittoolstoolkit) (both)',
    );
    const toolkitRef = extractMarkdownSection(
      reference,
      '## `stitchkit/tools/toolkit`',
      '## ',
    );
    expect(toolkitRef).toContain('ADR 0338');
    expect(
      missingBacktickedTokens(toolkitRef, [
        '@modelcontextprotocol/server',
        'stitchkit/tools/agent',
        'mountAgentTools',
      ]),
    ).toEqual([]);
    expect(toolkitRef).not.toContain(
      'both the `@modelcontextprotocol/server` and `ai` peers',
    );

    const cliGuide = readFileSync(join(root, 'docs/guide/cli.md'), 'utf8');
    const typedContext = extractMarkdownSection(cliGuide, '## Typed context', '## ');
    expect(typedContext).toContain('ADR 0338');
    expect(
      missingBacktickedTokens(typedContext, [
        'stitchkit/cli',
        'stitchkit/tools/toolkit',
        '@modelcontextprotocol/server',
        'stitchkit/tools/agent',
      ]),
    ).toEqual([]);
    expect(typedContext).not.toContain(
      'installs both `@modelcontextprotocol/server` and',
    );
  });
});

const SINGLE_CAP_STITCH_NAME = /\bStitchkit\b/;

function findSingleCapStitchNames(
  files: readonly { path: string; source: string }[],
): string[] {
  const offenders: string[] = [];
  for (const file of files) {
    if (SINGLE_CAP_STITCH_NAME.test(file.source)) offenders.push(file.path);
  }
  return offenders.sort();
}

describe('Stitch family naming casing', () => {
  test('detector catches single-capital Stitch names and allows lowercase and two-capital forms', () => {
    expect(
      findSingleCapStitchNames([
        { path: 'bad-kit.md', source: 'Built with Stitchkit.' },
        { path: 'bad-ui.md', source: 'Built with Stitchkit UI.' },
        {
          path: 'good-camel.md',
          source: 'Built with StitchKit and StitchKit UI.',
        },
        {
          path: 'good-lower.md',
          source: 'import from stitchkit and x-stitchkit-timeout-ms.',
        },
        {
          path: 'good-plist.md',
          source: 'Info.plist key StitchkitBundleSpecDigest stays stable.',
        },
      ]),
    ).toEqual(['bad-kit.md', 'bad-ui.md']);
  });

  test('live docs, UI, templates, package metadata and core source contain no single-capital Stitch names', () => {
    const scanRoots = [
      'docs/api',
      'docs/architecture',
      'docs/guide',
      'packages/core/src',
      'packages/tui/src',
      'packages/create-stitchkit/src',
      'packages/create-stitchkit/template',
      'packages/create-stitchkit/templates',
      'packages/create-stitchkit/examples',
    ];
    const singleFiles = [
      'README.md',
      'CONTRIBUTING.md',
      'packages/core/README.md',
      'packages/core/package.json',
      'packages/tui/package.json',
      'packages/create-stitchkit/README.md',
      'packages/create-stitchkit/UPGRADING.md',
      'packages/create-stitchkit/package.json',
      'skills/stitchkit/SKILL.md',
    ];
    const collected = new Map<string, string>();
    for (const relPath of singleFiles) {
      collected.set(relPath, readFileSync(join(root, relPath), 'utf8'));
    }
    const glob = new Glob('**/*.{md,ts,tsx,js,mjs,cjs,json}');
    for (const dir of scanRoots) {
      let count = 0;
      for (const file of glob.scanSync({ cwd: join(root, dir), absolute: true })) {
        const relPath = relative(root, file);
        if (
          relPath.includes('/node_modules/') ||
          relPath.includes('/dist/') ||
          relPath.endsWith('/bun.lock')
        ) {
          continue;
        }
        count += 1;
        collected.set(relPath, readFileSync(file, 'utf8'));
      }
      expect(count).toBeGreaterThan(0);
    }
    const files = [...collected.entries()].map(([path, source]) => ({ path, source }));
    expect(findSingleCapStitchNames(files)).toEqual([]);
  });
});
