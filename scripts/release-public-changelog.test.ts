import { afterAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { PublicChangelogFinding } from 'stitchdevkit/release';
import { git } from './local-git';
import {
  PUBLIC_SURFACE_PATH,
  PUBLIC_SURFACE_PRODUCERS_PATH,
} from './release-affects-names';
import { prepareTrain } from './release-prepare';
import {
  existsInCommit,
  PUBLIC_CHANGELOG_STANDARD_SINCE,
  usesPublicChangelogStandard,
  validateReleasePublicChangelog,
} from './release-public-changelog';
import { releasePlanForTag } from './release-train';
import {
  assertReleaseNotesMetadata,
  validateReleaseCommit,
  validateReleaseTag,
} from './release-validate';
import { readFromWorkingTree } from './starter-lockfile';

const REPO_ROOT = resolve(import.meta.dir, '..');
const WORKSPACES = ['packages/core', 'packages/tui', 'packages/create-stitchkit'];
const created: string[] = [];

afterAll(async () => {
  for (const dir of created) await rm(dir, { recursive: true, force: true });
});

function syntheticTree(given: Record<string, string>) {
  const files: Record<string, string> = { ...given };
  const versions: Record<string, string> = {};
  for (const dir of WORKSPACES) {
    files[`${dir}/package.json`] ??= JSON.stringify({ version: '0.0.0' });
    versions[dir] = JSON.parse(files[`${dir}/package.json`] ?? '{}').version;
  }
  files['bun.lock'] ??= Object.entries(versions)
    .map(
      ([dir, version]) =>
        `    "${dir}": {\n      "name": "x",\n      "version": "${version}",\n    },`,
    )
    .join('\n');
  files[PUBLIC_SURFACE_PATH] ??= JSON.stringify({
    'stitchkit/tools': ['mountAgent'],
    'stitchkit/process': ['runNativeCommand'],
  });
  files[PUBLIC_SURFACE_PRODUCERS_PATH] ??= JSON.stringify({});
  return (relativePath: string) => {
    const content = files[relativePath];
    return content === undefined
      ? Promise.reject(new Error(`missing ${relativePath}`))
      : Promise.resolve(content);
  };
}

describe('public changelog standard floors and shared StitchDevKit validation', () => {
  test('activates per-target floors cleanly while leaving historical releases compatible', () => {
    expect(PUBLIC_CHANGELOG_STANDARD_SINCE).toEqual({
      core: '0.138.1',
      'create-stitchkit': '0.9.7',
      tui: '0.5.13',
      macos: '0.1.0',
    });
    expect(usesPublicChangelogStandard('core', '0.138.0')).toBe(false);
    expect(usesPublicChangelogStandard('core', '0.138.1')).toBe(true);
    expect(usesPublicChangelogStandard('create-stitchkit', '0.9.6')).toBe(false);
    expect(usesPublicChangelogStandard('create-stitchkit', '0.9.7')).toBe(true);
    expect(usesPublicChangelogStandard('tui', '0.5.12')).toBe(false);
    expect(usesPublicChangelogStandard('tui', '0.5.13')).toBe(true);
  });

  test('accepts summary, Security second, #### Area subheadings, indented details, clickable ADR links, and Affects extraRules', async () => {
    const changelog = [
      '# Changelog',
      '',
      '## [0.139.0] - 2026-12-06',
      '',
      'Adopt the shared public changelog validator and enforce area-grouped release notes.',
      '',
      '### ⚠️ Breaking changes',
      '',
      '**Who must act:** callers passing removed legacy options to `mountAgent`.',
      '',
      '#### Tools',
      '',
      '- `stitchkit/tools` — remove legacy lifecycle flag ([ADR 0198](./docs/decisions/0198.md)):',
      '  - Previously, `mountAgent` accepted the deprecated `lifecycle` option.',
      '  - Now, pass explicit tool access options directly.',
      '  **Affects:** `stitchkit/tools` mountAgent(lifecycle)',
      '',
      '### Security',
      '',
      '- Redact credentials from diagnostic errors.',
      '',
      '### Added',
      '',
      '#### Release Tooling',
      '',
      '- Delegate changelog validation to shared public changelog rules.',
      '',
      '### Fixed',
      '',
      '#### Process Runner',
      '',
      '- `stitchkit/process` — stop child process groups deterministically:',
      '  - Reap descendants before returning settlement.',
      '  **Affects:** `stitchkit/process` runNativeCommand',
      '',
      '## [0.138.0] - 2026-12-05',
      '',
      '### Added',
      '',
      '- Previous release.',
      '',
    ].join('\n');

    const warnings: PublicChangelogFinding[] = [];
    const read = syntheticTree({
      'packages/core/package.json': JSON.stringify({
        version: '0.139.0',
        exports: { './tools': {}, './process': {} },
      }),
      'CHANGELOG.md': changelog,
      'docs/decisions/0198.md': '# ADR 0198\n',
      'docs/guide/upgrading.md': '## Released migration: 0.139.0\n\nUpdate calls.\n',
      'docs/guide/getting-started.md':
        '| `stitchkit/tools` | server | stable | tools |\n| `stitchkit/process` | server | evolving | process |\n',
    });

    const validated = await validateReleaseTag(REPO_ROOT, 'v0.139.0', {
      read,
      previousSurface: async () => new Map(),
      onWarning: (warning) => warnings.push(warning),
    });
    expect(validated.version).toBe('0.139.0');
    expect(warnings).toEqual([]);
  });
});

describe('public changelog standard refusals and soft warnings', () => {
  test('refuses missing summary, bad summary formatting, Security out of order, post-1.0 breaking minor, split bullets, and Cyrillic', async () => {
    const baseFiles = (
      version: string,
      changelog: string,
      migration = '# Upgrading\n',
    ) => ({
      'packages/core/package.json': JSON.stringify({
        version,
        exports: { './process': {} },
      }),
      'CHANGELOG.md': changelog,
      'docs/guide/upgrading.md': migration,
      'docs/guide/getting-started.md':
        '| `stitchkit/process` | server | evolving | process |\n',
    });
    const run = (version: string, changelog: string, migration?: string) =>
      validateReleaseTag(REPO_ROOT, `v${version}`, {
        read: syntheticTree(baseFiles(version, changelog, migration)),
        previousSurface: async () => new Map(),
        onWarning: () => undefined,
      });

    await expect(
      run('0.138.1', '## [0.138.1] - 2026-12-06\n\n### Fixed\n\n- Missing summary.\n'),
    ).rejects.toThrow(/invalid-summary/);

    await expect(
      run(
        '0.138.1',
        '## [0.138.1] - 2026-12-06\n\nSummary with `backticks` is refused.\n\n### Fixed\n\n- Item.\n',
      ),
    ).rejects.toThrow(/contains-backticks/);

    await expect(
      run(
        '0.138.1',
        [
          '## [0.138.1] - 2026-12-06',
          '',
          'Ship a security fix placed after Added incorrectly.',
          '',
          '### Added',
          '',
          '- Feature.',
          '',
          '### Security',
          '',
          '- Security patch.',
          '',
        ].join('\n'),
      ),
    ).rejects.toThrow(/security-section-order/);

    await expect(
      run(
        '1.3.0',
        [
          '## [1.3.0] - 2026-12-06',
          '',
          'Attempt a breaking change in a post-1.0 minor bump.',
          '',
          '### ⚠️ Breaking changes',
          '',
          '**Who must act:** callers of `runNativeCommand`.',
          '',
          '- `stitchkit/process` — remove option.',
          '  **Affects:** `stitchkit/process` runNativeCommand',
          '',
          '## [1.2.0] - 2026-12-01',
          '',
          '### Added',
          '',
          '- Previous release.',
          '',
        ].join('\n'),
        '## Released migration: 1.3.0\n\nMigrate.\n',
      ),
    ).rejects.toThrow(/breaking-in-minor/);

    const cyrillic = String.fromCodePoint(0x41f, 0x440, 0x438, 0x432, 0x435, 0x442);
    await expect(
      run(
        '0.138.1',
        `## [0.138.1] - 2026-12-06\n\nShip a clean summary paragraph.\n\n### Fixed\n\n- First item.\n\n- Second ${cyrillic}.\n`,
      ),
    ).rejects.toThrow(/split-bullet-list[\s\S]*non-english-cyrillic/);
  });

  test('emits non-blocking soft warnings for long headlines, unlinked docs paths, and unlinked ADR references', async () => {
    const warnings: PublicChangelogFinding[] = [];
    const read = syntheticTree({
      'packages/core/package.json': JSON.stringify({ version: '0.138.1', exports: {} }),
      'CHANGELOG.md': [
        '## [0.138.1] - 2026-12-06',
        '',
        'Exercise non-blocking soft warnings for changelog readability.',
        '',
        '### Added',
        '',
        `- ${'Very verbose headline clause '.repeat(12)}still passes.`,
        '- Mention unlinked `docs/guide/cli.md` and unlinked ADR 0348.',
        '',
      ].join('\n'),
      'docs/guide/upgrading.md': '# Upgrading\n',
    });
    const result = await validateReleaseTag(REPO_ROOT, 'v0.138.1', {
      read,
      previousSurface: async () => new Map(),
      onWarning: (warning) => warnings.push(warning),
    });
    expect(result.version).toBe('0.138.1');
    const codes = warnings.map((warning) => warning.code);
    expect(codes).toContain('bullet-too-long');
    expect(codes).toContain('unlinked-doc-path');
    expect(codes).toContain('unlinked-adr-reference');
  });
});

describe('public changelog deduplicated link errors, extraRule warnings, and fenced patches', () => {
  test('reports root-relative links once at file line, forwards extraRule warnings, and allows fenced breaking examples in patches', async () => {
    const plan = releasePlanForTag('v0.138.1');
    const rootRelChangelog = [
      '# Changelog',
      '',
      '## [0.138.1] - 2026-12-06',
      '',
      'Report root-relative links once at their real file line.',
      '',
      '### Fixed',
      '',
      '- See [guide](/docs/guide/cli.md).',
      '',
    ].join('\n');
    let caught = '';
    try {
      await validateReleasePublicChangelog({
        root: REPO_ROOT,
        plan,
        changelog: rootRelChangelog,
        exists: () => true,
        onWarning: () => undefined,
      });
    } catch (error) {
      caught = error instanceof Error ? error.message : String(error);
    }
    expect(caught.match(/invalid-relative-link/g)).toHaveLength(1);
    expect(caught).toContain('line 9: invalid-relative-link');

    const extraWarnings: PublicChangelogFinding[] = [];
    const fencedPatch = [
      '## [0.138.1] - 2026-12-06',
      '',
      'Keep fenced breaking heading examples valid inside patch releases.',
      '',
      '### Fixed',
      '',
      '- Documented example:',
      '  ```md',
      '  ### ⚠️ Breaking changes',
      '  ```',
      '',
    ].join('\n');
    await validateReleasePublicChangelog({
      root: REPO_ROOT,
      plan,
      changelog: fencedPatch,
      exists: () => true,
      extraRules: [
        async () => [
          { severity: 'warning', code: 'custom-note', message: 'advisory from extra' },
        ],
      ],
      onWarning: (warning) => extraWarnings.push(warning),
    });
    expect(extraWarnings.map((warning) => warning.code)).toContain('custom-note');

    const read = syntheticTree({
      'packages/core/package.json': JSON.stringify({ version: '0.138.1', exports: {} }),
      'CHANGELOG.md': fencedPatch,
      'docs/guide/upgrading.md': '# Upgrading\n',
    });
    await expect(
      validateReleaseTag(REPO_ROOT, 'v0.138.1', {
        read,
        previousSurface: async () => new Map(),
        onWarning: () => undefined,
      }),
    ).resolves.toMatchObject({ version: '0.138.1' });
  });
});

describe('public changelog commit-tree and companion prepare integration', () => {
  test('commit-tree validation checks relative links via git cat-file -e including anchors and directories', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stitchkit-commit-links-'));
    created.push(root);
    const put = async (files: Record<string, string>) => {
      for (const [rel, content] of Object.entries(files)) {
        const full = join(root, rel);
        await mkdir(dirname(full), { recursive: true });
        await writeFile(full, content);
      }
    };
    const commitAll = async (message: string) => {
      await git(root, ['add', '.']);
      await git(root, [
        '-c',
        'user.name=T',
        '-c',
        'user.email=t@e.invalid',
        'commit',
        '--no-gpg-sign',
        '--quiet',
        '-m',
        message,
      ]);
      return (await git(root, ['rev-parse', 'HEAD'])).trim();
    };

    await git(root, ['init', '--quiet']);
    const lock = WORKSPACES.map(
      (dir) =>
        `    "${dir}": {\n      "name": "x",\n      "version": "${dir === 'packages/create-stitchkit' ? '0.9.7' : '0.138.0'}",\n    },`,
    ).join('\n');
    await put({
      'release-train.json': JSON.stringify({
        schemaVersion: 1,
        releases: [{ target: 'create-stitchkit', version: '0.9.7' }],
      }),
      'packages/core/package.json': JSON.stringify({ version: '0.138.0' }),
      'packages/tui/package.json': JSON.stringify({ version: '0.138.0' }),
      'packages/create-stitchkit/package.json': JSON.stringify({ version: '0.9.7' }),
      'CHANGELOG.md': '## [0.138.0] - 2026-12-05\n\n### Added\n\n- Core.\n',
      'packages/create-stitchkit/UPGRADING.md': '# Starter Upgrading\n',
      'packages/create-stitchkit/CHANGELOG.md': [
        '## [0.9.7] - 2026-12-06',
        '',
        'Fix relative links inside starter changelog entries.',
        '',
        '### Fixed',
        '',
        '- Point to [missing](./MISSING.md).',
        '',
      ].join('\n'),
      'bun.lock': lock,
    });
    const brokenSha = await commitAll('release(train): starter in 0.9.7');
    await expect(
      validateReleaseCommit(
        root,
        { sha: brokenSha, subject: 'release(train): starter in 0.9.7' },
        { checkStarterLockfile: false, onWarning: () => undefined },
      ),
    ).rejects.toThrow(/broken-relative-link/);

    await put({
      'packages/create-stitchkit/docs/readme.md': '# Guide\n',
      'packages/create-stitchkit/CHANGELOG.md': [
        '## [0.9.7] - 2026-12-06',
        '',
        'Fix relative links inside starter changelog entries.',
        '',
        '### Fixed',
        '',
        '- Point to [`UPGRADING.md`](./UPGRADING.md#section) and [docs](./docs/).',
        '',
      ].join('\n'),
    });
    const goodSha = await commitAll('release(train): starter in 0.9.7');
    expect(
      await existsInCommit(root, goodSha)('packages/create-stitchkit/UPGRADING.md'),
    ).toBe(true);
    expect(await existsInCommit(root, goodSha)('packages/create-stitchkit/docs')).toBe(
      true,
    );
    expect(
      await existsInCommit(root, goodSha)('packages/create-stitchkit/MISSING.md'),
    ).toBe(false);
    await expect(
      validateReleaseCommit(
        root,
        { sha: goodSha, subject: 'release(train): starter in 0.9.7' },
        { checkStarterLockfile: false, onWarning: () => undefined },
      ),
    ).resolves.toMatchObject({ target: 'create-stitchkit', version: '0.9.7' });
  });

  test('auto-prepared stitchkit-tui companion release passes the strict summary and public changelog gate', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stitchkit-tui-companion-'));
    created.push(root);
    const put = async (rel: string, content: string) => {
      const full = join(root, rel);
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, content);
    };
    await put('packages/core/package.json', '{\n  "version": "0.138.0"\n}\n');
    await put(
      'CHANGELOG.md',
      [
        '# Changelog',
        '',
        '## [Unreleased]',
        '',
        'Ship a breaking core release that brings stitchkit-tui along.',
        '',
        '### ⚠️ Breaking changes',
        '',
        '**Who must act:** callers of `stitchkit`.',
        '',
        '- `stitchkit` — break root.',
        '  **Affects:** `stitchkit` behaviour',
        '',
        '## [0.138.0] - 2026-12-05',
        '',
        '### Added',
        '',
        '- Old.',
        '',
      ].join('\n'),
    );
    await put('packages/tui/package.json', '{\n  "version": "0.5.12"\n}\n');
    await put(
      'packages/tui/CHANGELOG.md',
      '# Changelog\n\n## [Unreleased]\n\n## [0.5.12] - 2026-12-05\n\n### Changed\n\n- Old.\n',
    );
    await put('packages/tui/UPGRADING.md', '# Upgrading\n');
    await put('packages/create-stitchkit/package.json', '{\n  "version": "0.9.6"\n}\n');
    await put(
      'docs/guide/upgrading.md',
      '# Upgrading\n\n## Unreleased migration: break-root\n\nDo it.\n',
    );
    await prepareTrain(root, [{ target: 'core', version: '0.139.0' }], '2026-12-06', {
      readHead: async () => undefined,
      readPublished: async (tag, file) => {
        if (tag !== 'stitchkit-tui-v0.5.12') return undefined;
        if (file === 'packages/tui/package.json')
          return '{ "version": "0.5.12", "peerDependencies": { "stitchkit": "workspace:^" } }';
        if (file === 'packages/core/package.json') return '{ "version": "0.138.0" }';
        return undefined;
      },
    });
    const tuiPlan = releasePlanForTag('stitchkit-tui-v0.5.13');
    const notes = await assertReleaseNotesMetadata(
      tuiPlan,
      readFromWorkingTree(root),
      async () => new Map(),
      { root, onWarning: () => undefined },
    );
    expect(notes).toContain(
      'Align stitchkit-tui peer compatibility with stitchkit 0.139.0.',
    );
    expect(notes).toContain('accepts `stitchkit@^0.139.0` as its peer');
  });
});
