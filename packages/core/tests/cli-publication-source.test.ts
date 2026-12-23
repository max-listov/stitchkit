import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertCleanCliSource,
  cliShippingInputsChanged,
  deriveCliVersionFromShippingInputs,
} from '../src/entrypoints/cli/publish';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: process.env.HOME ?? tmpdir(),
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  }).trim();
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeRepoFile(repo: string, relPath: string, content: string): void {
  const fullPath = join(repo, relPath);
  const parent = fullPath.slice(0, fullPath.lastIndexOf('/'));
  mkdirSync(parent, { recursive: true });
  writeFileSync(fullPath, content, 'utf8');
}

function createFixtureRepo(): {
  readonly repo: string;
  readonly c1: string;
  readonly c2: string;
  readonly c3: string;
  readonly c4: string;
} {
  const repo = makeTempDir('stitchkit-cli-source-');
  git(repo, ['init', '--initial-branch=main']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'user.name', 'Test Author']);

  // Commit 1: docs only — zero commits touching shippingPaths yet.
  writeRepoFile(repo, 'README.md', '# fixture\n');
  writeRepoFile(
    repo,
    'packages/cli/package.json',
    JSON.stringify({ name: 'demo', version: '2.4.9' }),
  );
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'init']);
  const c1 = git(repo, ['rev-parse', 'HEAD']);

  // Commit 2: changes packages/cli/src (counts as 1 for shippingPaths=['packages/cli/src', 'packages/shared'])
  writeRepoFile(repo, 'packages/cli/src/index.ts', 'export const v = 1;\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'cli src 1']);
  const c2 = git(repo, ['rev-parse', 'HEAD']);

  // Commit 3: changes unrelated backend file (should NOT bump version or trigger changed)
  writeRepoFile(repo, 'packages/backend/index.ts', 'export const b = 1;\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'backend only']);
  const c3 = git(repo, ['rev-parse', 'HEAD']);

  // Commit 4: bumps minor series and touches packages/shared
  writeRepoFile(
    repo,
    'packages/cli/package.json',
    JSON.stringify({ name: 'demo', version: '2.5.0' }),
  );
  writeRepoFile(repo, 'packages/shared/index.ts', 'export const s = 1;\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'shared + minor bump']);
  const c4 = git(repo, ['rev-parse', 'HEAD']);

  return { repo, c1, c2, c3, c4 };
}

describe('deriveCliVersionFromShippingInputs', () => {
  test('derives major.minor from packageJsonPath at commit and patch from shippingPaths count', async () => {
    const { repo, c1, c2, c3, c4 } = createFixtureRepo();
    const shippingPaths = ['packages/cli/src', 'packages/shared'];

    // c1 has 0 commits touching shippingPaths → patch 0
    expect(
      await deriveCliVersionFromShippingInputs({
        repository: repo,
        commit: c1,
        packageJsonPath: 'packages/cli/package.json',
        shippingPaths,
      }),
    ).toBe('2.4.0');

    // c2 touches packages/cli/src → patch 1; c3 touches backend only → stays 2.4.1
    expect(
      await deriveCliVersionFromShippingInputs({
        repository: repo,
        commit: c2,
        packageJsonPath: 'packages/cli/package.json',
        shippingPaths,
      }),
    ).toBe('2.4.1');
    expect(
      await deriveCliVersionFromShippingInputs({
        repository: repo,
        commit: c3,
        packageJsonPath: 'packages/cli/package.json',
        shippingPaths,
      }),
    ).toBe('2.4.1');

    // c4 bumps series to 2.5 and touches packages/shared → 2.5.2
    expect(
      await deriveCliVersionFromShippingInputs({
        repository: repo,
        commit: c4,
        packageJsonPath: 'packages/cli/package.json',
        shippingPaths,
      }),
    ).toBe('2.5.2');
  });

  test('refuses shallow repositories, subdirectories, and non-commit SHAs (tree, blob, tag)', async () => {
    const { repo, c4 } = createFixtureRepo();

    // Shallow clone must be refused
    const shallowDir = makeTempDir('stitchkit-cli-shallow-');
    git(shallowDir, ['clone', '--depth=1', `file://${repo}`, 'clone']);
    const shallowRepo = join(shallowDir, 'clone');
    const shallowHead = git(shallowRepo, ['rev-parse', 'HEAD']);
    await expect(
      deriveCliVersionFromShippingInputs({
        repository: shallowRepo,
        commit: shallowHead,
        packageJsonPath: 'packages/cli/package.json',
        shippingPaths: ['packages/cli'],
      }),
    ).rejects.toThrow(/shallow repository refused/);

    // Subdirectory of repo must be refused
    await expect(
      deriveCliVersionFromShippingInputs({
        repository: join(repo, 'packages'),
        commit: c4,
        packageJsonPath: 'packages/cli/package.json',
        shippingPaths: ['packages/cli'],
      }),
    ).rejects.toThrow(/repository root/);

    // Tree SHA, blob SHA, and annotated tag object SHA must be refused
    const treeSha = git(repo, ['rev-parse', `${c4}^{tree}`]);
    const blobSha = git(repo, ['rev-parse', `${c4}:packages/cli/package.json`]);
    git(repo, ['tag', '-a', 'v-annotated', '-m', 'annotated', c4]);
    const tagSha = git(repo, ['rev-parse', 'v-annotated']);

    for (const nonCommit of [treeSha, blobSha, tagSha]) {
      await expect(
        deriveCliVersionFromShippingInputs({
          repository: repo,
          commit: nonCommit,
          packageJsonPath: 'packages/cli/package.json',
          shippingPaths: ['packages/cli'],
        }),
      ).rejects.toThrow(/failed|not a commit object/);
    }
  });

  test('validates repository, commit, packageJsonPath, shippingPaths, timeoutMs, and signal', async () => {
    const { repo, c4 } = createFixtureRepo();

    await expect(
      deriveCliVersionFromShippingInputs({
        repository: 'relative/path',
        commit: c4,
        packageJsonPath: 'packages/cli/package.json',
        shippingPaths: ['packages/cli'],
      }),
    ).rejects.toThrow(TypeError);

    await expect(
      deriveCliVersionFromShippingInputs({
        repository: repo,
        commit: 'HEAD',
        packageJsonPath: 'packages/cli/package.json',
        shippingPaths: ['packages/cli'],
      }),
    ).rejects.toThrow(TypeError);

    for (const unsafe of [
      ':(exclude)packages/cli',
      '../escape',
      '/abs/path',
      '-flag',
      'a*b',
      'dir/',
    ]) {
      await expect(
        deriveCliVersionFromShippingInputs({
          repository: repo,
          commit: c4,
          packageJsonPath: 'packages/cli/package.json',
          shippingPaths: [unsafe],
        }),
      ).rejects.toThrow(TypeError);
    }

    await expect(
      deriveCliVersionFromShippingInputs({
        repository: repo,
        commit: c4,
        packageJsonPath: 'packages/cli/package.json',
        shippingPaths: [],
      }),
    ).rejects.toThrow(TypeError);

    await expect(
      deriveCliVersionFromShippingInputs({
        repository: repo,
        commit: c4,
        packageJsonPath: 'packages/cli/package.json',
        shippingPaths: ['packages/cli'],
        timeoutMs: 0,
      }),
    ).rejects.toThrow();

    const controller = new AbortController();
    controller.abort(new Error('cancelled-version'));
    await expect(
      deriveCliVersionFromShippingInputs({
        repository: repo,
        commit: c4,
        packageJsonPath: 'packages/cli/package.json',
        shippingPaths: ['packages/cli'],
        signal: controller.signal,
      }),
    ).rejects.toThrow(/cancelled-version/);
  });

  test('isolates git execution from parent GIT_DIR and GIT_WORK_TREE environment variables', async () => {
    const { repo, c2 } = createFixtureRepo();
    const decoy = makeTempDir('stitchkit-cli-decoy-');
    const prevGitDir = process.env.GIT_DIR;
    const prevWorkTree = process.env.GIT_WORK_TREE;
    process.env.GIT_DIR = join(decoy, 'nonexistent.git');
    process.env.GIT_WORK_TREE = decoy;
    try {
      expect(
        await deriveCliVersionFromShippingInputs({
          repository: repo,
          commit: c2,
          packageJsonPath: 'packages/cli/package.json',
          shippingPaths: ['packages/cli/src'],
        }),
      ).toBe('2.4.1');
    } finally {
      if (prevGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = prevGitDir;
      if (prevWorkTree === undefined) delete process.env.GIT_WORK_TREE;
      else process.env.GIT_WORK_TREE = prevWorkTree;
    }
  });
});

describe('cliShippingInputsChanged', () => {
  test('reports false across unrelated commits and true when any shippingPath changes', async () => {
    const { repo, c2, c3, c4 } = createFixtureRepo();
    const shippingPaths = ['packages/cli/src', 'packages/shared'];

    expect(
      await cliShippingInputsChanged({
        repository: repo,
        previousCommit: c2,
        nextCommit: c3,
        shippingPaths,
      }),
    ).toBe(false);

    expect(
      await cliShippingInputsChanged({
        repository: repo,
        previousCommit: c3,
        nextCommit: c4,
        shippingPaths,
      }),
    ).toBe(true);

    // Same commit is unchanged
    expect(
      await cliShippingInputsChanged({
        repository: repo,
        previousCommit: c4,
        nextCommit: c4,
        shippingPaths,
      }),
    ).toBe(false);
  });

  test('validates previousCommit, nextCommit, shippingPaths, timeoutMs, and signal in cliShippingInputsChanged', async () => {
    const { repo, c2, c4 } = createFixtureRepo();
    const treeSha = git(repo, ['rev-parse', `${c4}^{tree}`]);

    await expect(
      cliShippingInputsChanged({
        repository: repo,
        previousCommit: treeSha,
        nextCommit: c4,
        shippingPaths: ['packages/cli'],
      }),
    ).rejects.toThrow(/failed|not a commit object/);

    await expect(
      cliShippingInputsChanged({
        repository: repo,
        previousCommit: c2,
        nextCommit: 'not-a-sha',
        shippingPaths: ['packages/cli'],
      }),
    ).rejects.toThrow(TypeError);

    await expect(
      cliShippingInputsChanged({
        repository: repo,
        previousCommit: c2,
        nextCommit: c4,
        shippingPaths: ['packages/cli'],
        timeoutMs: -1,
      }),
    ).rejects.toThrow();

    const controller = new AbortController();
    controller.abort(new Error('cancelled-diff'));
    await expect(
      cliShippingInputsChanged({
        repository: repo,
        previousCommit: c2,
        nextCommit: c4,
        shippingPaths: ['packages/cli'],
        signal: controller.signal,
      }),
    ).rejects.toThrow(/cancelled-diff/);
  });
});

describe('assertCleanCliSource', () => {
  test('returns verified HEAD on clean tree and checks expectedCommit and servingSource', async () => {
    const { repo, c3, c4 } = createFixtureRepo();
    const aliasParent = makeTempDir('stitchkit-cli-symlink-');
    const symlinkedRepo = join(aliasParent, 'live-source');
    symlinkSync(repo, symlinkedRepo);
    const otherDir = makeTempDir('stitchkit-cli-other-');

    expect(
      await assertCleanCliSource({
        repository: repo,
        expectedCommit: c4,
        servingSource: symlinkedRepo,
      }),
    ).toBe(c4);

    await expect(
      assertCleanCliSource({
        repository: repo,
        expectedCommit: c3,
      }),
    ).rejects.toThrow(/does not match expected commit/);

    await expect(
      assertCleanCliSource({
        repository: repo,
        servingSource: otherDir,
      }),
    ).rejects.toThrow(/does not match serving source/);
  });

  test('refuses tracked edits and respects untrackedPaths globs even when status.showUntrackedFiles=no', async () => {
    const { repo, c4 } = createFixtureRepo();
    // Override local git config to verify --untracked-files=normal cannot be silently bypassed
    git(repo, ['config', 'status.showUntrackedFiles', 'no']);

    // Untracked runtime file outside shipping paths
    writeRepoFile(repo, 'runtime/state.json', '{}\n');

    // Without untrackedPaths: ANY untracked file is refused despite status.showUntrackedFiles=no
    await expect(assertCleanCliSource({ repository: repo })).rejects.toThrow(
      /clean working tree/,
    );

    // With untrackedPaths scoping to shipping paths + glob: sibling runtime state is allowed
    expect(
      await assertCleanCliSource({
        repository: repo,
        untrackedPaths: ['packages/cli', 'scripts/lib/cli-publication*'],
      }),
    ).toBe(c4);

    // Untracked file matching the glob in untrackedPaths MUST be refused
    writeRepoFile(repo, 'scripts/lib/cli-publication-extra.ts', 'export {};\n');
    await expect(
      assertCleanCliSource({
        repository: repo,
        untrackedPaths: ['packages/cli', 'scripts/lib/cli-publication*'],
      }),
    ).rejects.toThrow(/untracked shipping inputs/);

    rmSync(join(repo, 'scripts/lib/cli-publication-extra.ts'));

    // Tracked edit is refused even with untrackedPaths
    writeRepoFile(repo, 'README.md', '# modified\n');
    await expect(
      assertCleanCliSource({
        repository: repo,
        untrackedPaths: ['packages/cli'],
      }),
    ).rejects.toThrow(/tracked changes/);
  });

  test('validates untrackedPaths, servingSource, timeoutMs, and signal in assertCleanCliSource', async () => {
    const { repo } = createFixtureRepo();

    await expect(
      assertCleanCliSource({ repository: repo, untrackedPaths: [] }),
    ).rejects.toThrow(TypeError);

    await expect(
      assertCleanCliSource({
        repository: repo,
        untrackedPaths: [':(exclude)packages/cli'],
      }),
    ).rejects.toThrow(TypeError);

    await expect(
      assertCleanCliSource({ repository: repo, servingSource: 'relative/path' }),
    ).rejects.toThrow(TypeError);

    await expect(
      assertCleanCliSource({ repository: repo, timeoutMs: 0 }),
    ).rejects.toThrow();

    const controller = new AbortController();
    controller.abort(new Error('cancelled-clean'));
    await expect(
      assertCleanCliSource({ repository: repo, signal: controller.signal }),
    ).rejects.toThrow(/cancelled-clean/);
  });

  test('reads versions and diffs from a bare repository while refusing bare subdirectories, non-bare .git, and bare clean-source checks', async () => {
    const { repo, c2, c3, c4 } = createFixtureRepo();
    const shippingPaths = ['packages/cli/src', 'packages/shared'];
    const bareParent = makeTempDir('stitchkit-cli-bare-');
    git(bareParent, ['clone', '--bare', `file://${repo}`, 'repo.git']);
    const bareRepo = join(bareParent, 'repo.git');

    expect(
      await deriveCliVersionFromShippingInputs({
        repository: bareRepo,
        commit: c4,
        packageJsonPath: 'packages/cli/package.json',
        shippingPaths,
      }),
    ).toBe('2.5.2');
    expect(
      await cliShippingInputsChanged({
        repository: bareRepo,
        previousCommit: c3,
        nextCommit: c4,
        shippingPaths,
      }),
    ).toBe(true);
    expect(
      await cliShippingInputsChanged({
        repository: bareRepo,
        previousCommit: c2,
        nextCommit: c3,
        shippingPaths,
      }),
    ).toBe(false);

    // assertCleanCliSource requires a worktree root, never a bare repository
    await expect(assertCleanCliSource({ repository: bareRepo })).rejects.toThrow(
      /not a git working tree/,
    );

    // Subdirectory of a bare repository must be refused
    await expect(
      deriveCliVersionFromShippingInputs({
        repository: join(bareRepo, 'objects'),
        commit: c4,
        packageJsonPath: 'packages/cli/package.json',
        shippingPaths,
      }),
    ).rejects.toThrow(/bare git repository root/);

    // Non-bare .git directory must be refused by all helpers
    await expect(
      deriveCliVersionFromShippingInputs({
        repository: join(repo, '.git'),
        commit: c4,
        packageJsonPath: 'packages/cli/package.json',
        shippingPaths,
      }),
    ).rejects.toThrow(/worktree root or bare repository root/);
    await expect(
      cliShippingInputsChanged({
        repository: join(repo, '.git'),
        previousCommit: c3,
        nextCommit: c4,
        shippingPaths,
      }),
    ).rejects.toThrow(/worktree root or bare repository root/);
  });

  test('refuses unsafe packageJsonPath, invalid semver or __proto__ package.json, and ignores diff.external', async () => {
    const { repo, c2, c3, c4 } = createFixtureRepo();
    const shippingPaths = ['packages/cli/src', 'packages/shared'];

    for (const unsafePkg of [
      '../pkg.json',
      ':pkg.json',
      'packages/*/package.json',
      'packages/cli/',
    ]) {
      await expect(
        deriveCliVersionFromShippingInputs({
          repository: repo,
          commit: c4,
          packageJsonPath: unsafePkg,
          shippingPaths,
        }),
      ).rejects.toThrow(TypeError);
    }

    // diff.external must be ignored by --no-ext-diff
    git(repo, ['config', 'diff.external', '/bin/false']);
    git(repo, ['config', 'diff.trustExitCode', 'true']);
    expect(
      await cliShippingInputsChanged({
        repository: repo,
        previousCommit: c2,
        nextCommit: c3,
        shippingPaths,
      }),
    ).toBe(false);
    expect(
      await cliShippingInputsChanged({
        repository: repo,
        previousCommit: c3,
        nextCommit: c4,
        shippingPaths,
      }),
    ).toBe(true);

    // Invalid semver versions and __proto__ keys in package.json at <commit> must be refused
    for (const badBody of [
      JSON.stringify({ name: 'demo', version: '01.2.0' }),
      JSON.stringify({ name: 'demo', version: '1.2.3-rc.1' }),
      JSON.stringify({ name: 'demo', version: '1.2' }),
      '{"name":"demo","version":"1.2.0","__proto__":{"polluted":true}}',
    ]) {
      writeRepoFile(repo, 'packages/cli/package.json', badBody);
      git(repo, ['add', 'packages/cli/package.json']);
      git(repo, ['commit', '-m', 'bad package.json']);
      const badCommit = git(repo, ['rev-parse', 'HEAD']);
      await expect(
        deriveCliVersionFromShippingInputs({
          repository: repo,
          commit: badCommit,
          packageJsonPath: 'packages/cli/package.json',
          shippingPaths,
        }),
      ).rejects.toThrow();
    }
  });
});
