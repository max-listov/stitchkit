import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { git } from './local-git';
import { buildGithubReleaseBody, githubReleaseTitle } from './release-github-body';
import { releasePlanForTag } from './release-train';

const REPO_ROOT = resolve(import.meta.dir, '..');
const created: string[] = [];

afterAll(async () => {
  for (const dir of created) await rm(dir, { recursive: true, force: true });
});

async function makeTempTree(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'stitchkit-gh-release-body-'));
  created.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content);
  }
  return dir;
}

describe('GitHub Release titles never duplicate the package prefix', () => {
  test('formats core, create-stitchkit and stitchkit-tui titles cleanly', () => {
    expect(githubReleaseTitle(releasePlanForTag('v0.138.1'))).toBe('stitchkit v0.138.1');
    expect(githubReleaseTitle(releasePlanForTag('create-stitchkit-v0.9.7'))).toBe(
      'create-stitchkit v0.9.7',
    );
    expect(githubReleaseTitle(releasePlanForTag('stitchkit-tui-v0.5.13'))).toBe(
      'stitchkit-tui v0.5.13',
    );
  });
});

describe('GitHub Release body rewrites relative links from dirname(changelogPath) and appends Full Changelog', () => {
  test('rewrites historical create-stitchkit-v0.9.6 ./UPGRADING.md without HTTP 404 path drift', async () => {
    const body = await buildGithubReleaseBody({
      root: REPO_ROOT,
      tag: 'create-stitchkit-v0.9.6',
    });
    expect(body).toContain(
      '[`UPGRADING.md`](https://github.com/max-listov/stitchkit/blob/create-stitchkit-v0.9.6/packages/create-stitchkit/UPGRADING.md#operation-effects-gate)',
    );
    expect(body).not.toContain('/blob/create-stitchkit-v0.9.6/UPGRADING.md');
    expect(body).toContain(
      '**Full Changelog:** https://github.com/max-listov/stitchkit/compare/create-stitchkit-v0.9.5...create-stitchkit-v0.9.6',
    );
    const legacyCompact = await buildGithubReleaseBody({
      root: REPO_ROOT,
      tag: 'create-stitchkit-v0.9.6',
      maxBodyBytes: Buffer.byteLength(body, 'utf8') - 1,
    });
    expect(legacyCompact).toContain(
      'https://github.com/max-listov/stitchkit/blob/create-stitchkit-v0.9.6/packages/create-stitchkit/CHANGELOG.md',
    );
    expect(legacyCompact).toContain('Full Changelog');
  });

  test('new create-stitchkit release validates links via dirname(changelogPath), rewrites relative links, and refuses missing targets', async () => {
    const root = await makeTempTree({
      'docs/guide/upgrading.md': '# Upgrading\n',
      'packages/create-stitchkit/UPGRADING.md': '# Starter Upgrading\n',
      'packages/create-stitchkit/CHANGELOG.md': [
        '# Changelog',
        '',
        '## [0.9.7] - 2026-12-06',
        '',
        'Fix relative release note links and adopt the shared public changelog standard.',
        '',
        '### Changed',
        '',
        '- Update starter docs link to [`UPGRADING.md`](./UPGRADING.md#step-1) and [core guide](../../docs/guide/upgrading.md).',
        '  - Keep literal inline `[untouched](./missing.md)` outside rewriting.',
        '    ```md',
        '    [fenced](./also-missing.md)',
        '    ```',
        '',
        '## [0.9.6] - 2026-12-05',
        '',
        '### Changed',
        '',
        '- Previous starter release.',
        '',
      ].join('\n'),
    });

    const warnings: string[] = [];
    const body = await buildGithubReleaseBody({
      root,
      tag: 'create-stitchkit-v0.9.7',
      onWarning: (warning) => warnings.push(warning.code),
    });
    expect(warnings).toEqual([]);
    expect(body).toContain(
      '[`UPGRADING.md`](https://github.com/max-listov/stitchkit/blob/create-stitchkit-v0.9.7/packages/create-stitchkit/UPGRADING.md#step-1)',
    );
    expect(body).toContain(
      '[core guide](https://github.com/max-listov/stitchkit/blob/create-stitchkit-v0.9.7/docs/guide/upgrading.md)',
    );
    expect(body).toContain('`[untouched](./missing.md)`');
    expect(body).toContain('[fenced](./also-missing.md)');
    expect(body).toContain(
      '**Full Changelog:** https://github.com/max-listov/stitchkit/compare/create-stitchkit-v0.9.6...create-stitchkit-v0.9.7',
    );

    const brokenRoot = await makeTempTree({
      'packages/create-stitchkit/CHANGELOG.md': [
        '# Changelog',
        '',
        '## [0.9.7] - 2026-12-06',
        '',
        'Ship starter update with broken relative link target.',
        '',
        '### Fixed',
        '',
        '- Broken link to [missing guide](./DOES_NOT_EXIST.md).',
        '',
      ].join('\n'),
    });
    await expect(
      buildGithubReleaseBody({ root: brokenRoot, tag: 'create-stitchkit-v0.9.7' }),
    ).rejects.toThrow(/broken-relative-link/);
  });

  test('new core and stitchkit-tui releases rewrite links from their own changelog directories and enforce byte ceiling fallback', async () => {
    const root = await makeTempTree({
      'docs/decisions/0348-example.md': '# ADR 0348\n',
      'CHANGELOG.md': [
        '# Changelog',
        '',
        '## [0.138.1] - 2026-12-06',
        '',
        'Support structured changelog summaries and area headings in upgrade planning.',
        '',
        '### Fixed',
        '',
        '- Parse area headings cleanly ([ADR 0348](./docs/decisions/0348-example.md)).',
        '- Preserve indented details, fenced snippets, and Affects metadata across historical and structured releases.',
        '',
        '## [0.138.0] - 2026-12-05',
        '',
        '### Added',
        '',
        '- Previous core release.',
        '',
      ].join('\n'),
      'packages/tui/UPGRADING.md': '# TUI Upgrading\n',
      'packages/tui/CHANGELOG.md': [
        '# Changelog',
        '',
        '## [0.5.13] - 2026-12-06',
        '',
        'Align stitchkit-tui peer compatibility with stitchkit 0.139.0.',
        '',
        '### Changed',
        '',
        '- See [`UPGRADING.md`](./UPGRADING.md#v0-5) for terminal migration notes.',
        '',
        '## [0.5.12] - 2026-12-05',
        '',
        '### Changed',
        '',
        '- Previous TUI release.',
        '',
      ].join('\n'),
    });

    const coreBody = await buildGithubReleaseBody({ root, tag: 'v0.138.1' });
    expect(coreBody).toContain(
      '[ADR 0348](https://github.com/max-listov/stitchkit/blob/v0.138.1/docs/decisions/0348-example.md)',
    );
    expect(coreBody).toContain(
      '**Full Changelog:** https://github.com/max-listov/stitchkit/compare/v0.138.0...v0.138.1',
    );

    const tuiBody = await buildGithubReleaseBody({ root, tag: 'stitchkit-tui-v0.5.13' });
    expect(tuiBody).toContain(
      '[`UPGRADING.md`](https://github.com/max-listov/stitchkit/blob/stitchkit-tui-v0.5.13/packages/tui/UPGRADING.md#v0-5)',
    );
    expect(tuiBody).toContain(
      '**Full Changelog:** https://github.com/max-listov/stitchkit/compare/stitchkit-tui-v0.5.12...stitchkit-tui-v0.5.13',
    );

    const compact = await buildGithubReleaseBody({
      root,
      tag: 'v0.138.1',
      maxBodyBytes: Buffer.byteLength(coreBody, 'utf8') - 1,
    });
    expect(Buffer.byteLength(compact, 'utf8')).toBeLessThan(
      Buffer.byteLength(coreBody, 'utf8'),
    );
    expect(compact).toContain(
      'Support structured changelog summaries and area headings in upgrade planning.',
    );
    expect(compact).toContain(
      '[`CHANGELOG.md`](https://github.com/max-listov/stitchkit/blob/v0.138.1/CHANGELOG.md)',
    );
    expect(compact).toContain(
      '**Full Changelog:** https://github.com/max-listov/stitchkit/compare/v0.138.0...v0.138.1',
    );
  });
});

describe('actual .github/workflows/release.yml GitHub Release step', () => {
  const WorkflowSchema = z.object({
    jobs: z.object({
      publish: z.object({
        steps: z.array(
          z.object({ name: z.string().optional(), run: z.string().optional() }),
        ),
      }),
    }),
  });

  test('installs frozen lockfile before validation and creates clean titles and rewritten notes without jq template', () => {
    const source = readFileSync(join(REPO_ROOT, '.github/workflows/release.yml'), 'utf8');
    expect(source).not.toContain('github-release-body.jq');
    const steps = WorkflowSchema.parse(Bun.YAML.parse(source)).jobs.publish.steps;
    const installIdx = steps.findIndex((step) =>
      step.run?.includes('bun install --frozen-lockfile --ignore-scripts'),
    );
    const validateIdx = steps.findIndex(
      (step) => step.name === 'Validate tag, package version and release notes',
    );
    expect(installIdx).toBeGreaterThan(-1);
    expect(installIdx).toBeLessThan(validateIdx);

    const step = steps.find(
      (entry) =>
        entry.name === 'Create the GitHub release from the validated changelog entry',
    );
    if (!step?.run) throw new Error('Missing GitHub release creation step');

    const scratch = mkdtempSync(join(tmpdir(), 'stitchkit-gh-step-'));
    created.push(scratch);
    const tools = join(scratch, 'tools');
    mkdirSync(tools);
    const ghLog = join(scratch, 'gh-calls.log');
    writeFileSync(
      join(tools, 'gh'),
      `#!/bin/sh
if [ "$1" = "release" ] && [ "$2" = "view" ]; then
  exit 1
fi
printf '%s\\n' "$*" > "$GH_LOG"
exit 0
`,
      { mode: 0o755 },
    );
    const command = step.run.replaceAll(
      'bun scripts/release-plan.ts',
      `"${process.execPath}" "${join(REPO_ROOT, 'scripts/release-plan.ts')}"`,
    );

    for (const [tag, target, expectedTitle, expectedLatest] of [
      ['create-stitchkit-v0.9.6', 'create-stitchkit', 'create-stitchkit v0.9.6', 'false'],
      ['stitchkit-tui-v0.5.12', 'tui', 'stitchkit-tui v0.5.12', 'false'],
      ['v0.138.0', 'core', 'stitchkit v0.138.0', 'true'],
    ] as const) {
      writeFileSync(join(scratch, 'release-plan.json'), JSON.stringify({ target }));
      const result = spawnSync('bash', ['-euc', command], {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          PATH: `${tools}:${dirname(process.execPath)}:/usr/bin:/bin`,
          RUNNER_TEMP: scratch,
          GITHUB_REF_NAME: tag,
          GITHUB_REPOSITORY: 'max-listov/stitchkit',
          GITHUB_SERVER_URL: 'https://github.com',
          GH_LOG: ghLog,
        },
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(result.status, result.stderr).toBe(0);
      const args = readFileSync(ghLog, 'utf8').trim();
      expect(args).toContain(`--latest=${expectedLatest}`);
      expect(args).toContain(`--title ${expectedTitle}`);
      const notes = readFileSync(join(scratch, 'release-notes.md'), 'utf8');
      if (tag === 'create-stitchkit-v0.9.6') {
        expect(notes).toContain(
          'https://github.com/max-listov/stitchkit/blob/create-stitchkit-v0.9.6/packages/create-stitchkit/UPGRADING.md#operation-effects-gate',
        );
        expect(notes).toContain(
          '**Full Changelog:** https://github.com/max-listov/stitchkit/compare/create-stitchkit-v0.9.5...create-stitchkit-v0.9.6',
        );
      }
    }
    rmSync(scratch, { recursive: true, force: true });
  }, 30_000);

  test('release-plan.ts github-release-body runs StitchKit extraRules on releases at or above the floor', async () => {
    const scratch = await makeTempTree({
      'packages/core/package.json': JSON.stringify({
        version: '0.139.0',
        exports: { './process': {} },
      }),
      'packages/core/tests/fixtures/public-surface.json': JSON.stringify({
        'stitchkit/process': ['runNativeCommand'],
      }),
      'packages/core/tests/fixtures/public-surface-producers.json': JSON.stringify({}),
      'docs/guide/getting-started.md':
        '| `stitchkit/process` | server | evolving | process |\n',
      'docs/guide/upgrading.md': '## Released migration: 0.139.0\n\nUpdate calls.\n',
      'docs/decisions/0348-example.md': '# ADR 0348\n',
      'CHANGELOG.md': [
        '# Changelog',
        '',
        '## [0.139.0] - 2026-12-06',
        '',
        'Enforce public changelog rules and Affects metadata in release body CLI.',
        '',
        '### ⚠️ Breaking changes',
        '',
        '**Who must act:** callers of `runNativeCommand`.',
        '',
        '- `stitchkit/process` — remove legacy flag ([ADR 0348](./docs/decisions/0348-example.md)).',
        '  **Affects:** `stitchkit/process` runNativeCommand',
        '',
        '## [0.138.0] - 2026-12-05',
        '',
        '### Fixed',
        '',
        '- Prior release.',
        '',
      ].join('\n'),
    });
    await git(scratch, ['init', '--quiet']);
    await git(scratch, ['add', '.']);
    await git(scratch, [
      '-c',
      'user.name=T',
      '-c',
      'user.email=t@e.invalid',
      'commit',
      '--no-gpg-sign',
      '--quiet',
      '-m',
      'chore: seed v0.138.0',
    ]);
    await git(scratch, ['tag', 'v0.138.0']);

    const runCli = () =>
      spawnSync(
        process.execPath,
        [
          join(REPO_ROOT, 'scripts/release-plan.ts'),
          'github-release-body',
          'v0.139.0',
          '--root',
          scratch,
        ],
        { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15_000 },
      );

    const ok = runCli();
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toContain(
      '[ADR 0348](https://github.com/max-listov/stitchkit/blob/v0.139.0/docs/decisions/0348-example.md)',
    );
    expect(ok.stdout).toContain(
      '**Full Changelog:** https://github.com/max-listov/stitchkit/compare/v0.138.0...v0.139.0',
    );

    // Negative control: dropping **Affects:** must fail via stitchkitChangelogExtraRules.
    writeFileSync(
      join(scratch, 'CHANGELOG.md'),
      readFileSync(join(scratch, 'CHANGELOG.md'), 'utf8').replace(
        '  **Affects:** `stitchkit/process` runNativeCommand\n',
        '',
      ),
    );
    const missingAffects = runCli();
    expect(missingAffects.status).not.toBe(0);
    expect(missingAffects.stderr).toContain('core-affects');
  }, 30_000);
});
