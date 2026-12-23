import { describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import {
  PUBLIC_SURFACE_PATH,
  PUBLIC_SURFACE_PRODUCERS_PATH,
} from './release-affects-names';
import { isReleaseCommitSubject } from './release-subject';
import {
  RELEASE_TARGETS,
  ReleaseTargetSchema,
  releasePlanForTag,
  releaseTagForTarget,
  targetForTag,
} from './release-train';
import { releaseCandidateIdentity, validateReleaseCommit } from './release-validate';

const SHA = '1'.repeat(40);
const BREAKING = '### ⚠️ Breaking changes';

const root = resolve(import.meta.dir, '..');

/** A tree the check reads instead of the repository — one file at a time. */
// Every tree carries the workspace manifests and a lockfile that agrees with
// them, unless a test says otherwise: the lockfile gate has its own tests.
const TRAIN_0_999_0 = JSON.stringify({
  schemaVersion: 1,
  releases: [{ target: 'core', version: '0.999.0' }],
});
const WORKSPACES = ['packages/core', 'packages/tui', 'packages/create-stitchkit'];
const lockFor = (versions: Record<string, string>) =>
  Object.entries(versions)
    .map(
      ([dir, version]) =>
        `    "${dir}": {\n      "name": "x",\n      "version": "${version}",\n    },`,
    )
    .join('\n');
const treeOf = (given: Record<string, string>) => (relativePath: string) => {
  const files: Record<string, string> = { ...given };
  const versions: Record<string, string> = {};
  for (const dir of WORKSPACES) {
    files[`${dir}/package.json`] ??= JSON.stringify({ version: '0.0.0' });
    versions[dir] = JSON.parse(files[`${dir}/package.json`] ?? '{}').version;
  }
  files['bun.lock'] ??= lockFor(versions);
  files['release-train.json'] ??= TRAIN_0_999_0;
  // The exports the items below name, so their `**Affects:**` names exist in the tree.
  files[PUBLIC_SURFACE_PATH] ??= JSON.stringify({
    stitchkit: ['ApiError', 'createLiveState'],
    'stitchkit/live': ['createLiveState', 'LiveStateSnapshot'],
    'stitchkit/tools': ['mountAgent'],
  });
  files[PUBLIC_SURFACE_PRODUCERS_PATH] ??= JSON.stringify({});
  const contents = files[relativePath];
  if (contents === undefined) {
    return Promise.reject(new Error(`no ${relativePath} in this tree`));
  }
  return Promise.resolve(contents);
};

const SUMMARY = 'Ship validated release metadata changes for synthetic testing.';

const coreTree = (changelogSection: string, migration: string) =>
  treeOf({
    'packages/core/package.json': JSON.stringify({ version: '0.999.0' }),
    'CHANGELOG.md': ['## [0.999.0] — x', '', SUMMARY, '', changelogSection, ''].join(
      '\n',
    ),
    'docs/guide/upgrading.md': migration,
  });

const ADDITIVE = ['### Added', '', '- One genuinely new export nobody had before.'].join(
  '\n',
);
const BREAKING_NO_AUDIENCE = [
  '### ⚠️ Breaking changes',
  '',
  '- **Something moved**, and this section never says who has to act on it.',
].join('\n');
const RELEASED_MIGRATION = ['## Released migration: 0.999.0', '', 'Do the thing.'].join(
  '\n',
);

describe('a release commit is checked before it costs a gate', () => {
  test('one table names the tag, directory and changelog of every target', () => {
    for (const target of ReleaseTargetSchema.options) {
      const info = RELEASE_TARGETS[target];
      const tag = `${info.tagPrefix}1.2.3`;
      expect(targetForTag(tag)).toEqual({ target, version: '1.2.3' });
      expect(releasePlanForTag(tag)).toEqual({
        target,
        packageName: info.packageName,
        packageDir: info.directory,
        changelog: info.changelog,
        version: '1.2.3',
      });
    }
    expect(releaseTagForTarget('core', '1.2.3')).toBe('v1.2.3');
    expect(releaseTagForTarget('create-stitchkit', '1.2.3')).toBe(
      'create-stitchkit-v1.2.3',
    );
    expect(releaseTagForTarget('tui', '1.2.3')).toBe('stitchkit-tui-v1.2.3');
    expect(targetForTag('other-v1')).toBeUndefined();
    expect(() => releasePlanForTag('other-v1')).toThrow('Unsupported release tag');
    expect(() => releasePlanForTag('v')).toThrow('missing a version');
  });

  test('one candidate identity separates exact-SHA CI from tag publication', () => {
    expect(
      releaseCandidateIdentity(
        {
          target: 'core',
          packageName: 'stitchkit',
          packageDir: 'packages/core',
          changelog: 'CHANGELOG.md',
          version: '9.9.0',
        },
        SHA,
      ),
    ).toEqual({
      schemaVersion: 1,
      target: 'core',
      packageName: 'stitchkit',
      packageDir: 'packages/core',
      changelog: 'CHANGELOG.md',
      version: '9.9.0',
      sha: SHA,
      tag: 'v9.9.0',
      ci: { workflow: 'ci.yml', event: 'push', headSha: SHA },
      publication: { workflow: 'release.yml', event: 'push', tag: 'v9.9.0' },
    });
  });

  test('refuses a breaking section with no audience line — at the COMMIT', async () => {
    // The whole point: this used to be discoverable only when the tag was
    // pushed, which is after the full local gate and a CI run, and after the
    // commit is public. 0.67.0 paid for that with a second release commit.
    await expect(
      validateReleaseCommit(
        root,
        { sha: SHA, subject: 'release(train): a thing in 0.999.0' },
        { read: coreTree(BREAKING_NO_AUDIENCE, RELEASED_MIGRATION) },
      ),
    ).rejects.toThrow(/Who must act/);
  });

  test('refuses a train that names a version the manifest does not carry', async () => {
    await expect(
      validateReleaseCommit(
        root,
        { sha: SHA, subject: 'release(train): a thing in 0.999.1' },
        {
          read: treeOf({
            'packages/core/package.json': JSON.stringify({ version: '0.999.0' }),
            'release-train.json': JSON.stringify({
              schemaVersion: 1,
              releases: [{ target: 'core', version: '0.999.1' }],
            }),
          }),
        },
      ),
    ).rejects.toThrow(/does not match stitchkit package version 0\.999\.0/);
  });

  test('refuses a subject that is not a release commit, and every retired scope', async () => {
    for (const subject of [
      'fix(server): a thing',
      'release(core): a thing in 0.999.0',
      'release(tui): a thing in 0.999.0',
    ]) {
      await expect(
        validateReleaseCommit(
          root,
          { sha: SHA, subject },
          { read: coreTree(ADDITIVE, RELEASED_MIGRATION) },
        ),
      ).rejects.toThrow(/not a release commit subject/);
    }
  });

  test('a commit that carries more than release metadata, or nothing, is refused', async () => {
    const options = { read: coreTree(ADDITIVE, RELEASED_MIGRATION) };
    const commit = { sha: SHA, subject: 'release(train): a thing in 0.999.0' };
    await expect(
      validateReleaseCommit(root, commit, {
        ...options,
        changedFiles: async () => ['CHANGELOG.md', 'packages/core/src/server/handler.ts'],
      }),
    ).rejects.toThrow(/more than release metadata/);
    await expect(
      validateReleaseCommit(root, commit, { ...options, changedFiles: async () => [] }),
    ).rejects.toThrow(/is empty/);
    await expect(
      validateReleaseCommit(root, commit, {
        ...options,
        changedFiles: async () => ['CHANGELOG.md', 'release-train.json', 'bun.lock'],
      }),
    ).resolves.toMatchObject({ version: '0.999.0' });
  });

  test('a repaired release checks files on its metadata commit', async () => {
    const metadataSha = '2'.repeat(40);
    let inspected = '';
    await expect(
      validateReleaseCommit(
        root,
        {
          sha: SHA,
          metadataSha,
          subject: 'release(train): a repaired thing in 0.999.0',
        },
        {
          read: coreTree(ADDITIVE, RELEASED_MIGRATION),
          changedFiles: async (sha) => {
            inspected = sha;
            return ['CHANGELOG.md', 'release-train.json', 'bun.lock'];
          },
        },
      ),
    ).resolves.toMatchObject({ version: '0.999.0' });
    expect(inspected).toBe(metadataSha);
  });

  test('accepts a well-formed additive release commit', async () => {
    const validated = await validateReleaseCommit(
      root,
      { sha: SHA, subject: 'release(train): a thing in 0.999.0' },
      { read: coreTree(ADDITIVE, RELEASED_MIGRATION) },
    );
    expect(validated.version).toBe('0.999.0');
    expect(validated.packageName).toBe('stitchkit');
  });
});

describe('a release commit: its breaking metadata', () => {
  describe('breaking metadata validation preserves disclosure without a calendar limit — ADR 0204', () => {
    const GUIDE = [
      '| Import | Use in | Maturity | Holds |',
      '|--------|--------|----------|-------|',
      '| `stitchkit/tools` | server | stable | tools |',
      '| `stitchkit/live` | browser **and** server | evolving | watched reads |',
    ].join('\n');
    const MIGRATION = ['## Released migration: 0.999.0', '', 'Do the thing.'].join('\n');
    const breaking = (entry: string) =>
      [SUMMARY, '', BREAKING, '', entry, '', '**Who must act:** anyone calling it.'].join(
        '\n',
      );
    const STABLE_ENTRY = [
      '- `stitchkit/tools` — **a tool moved**, because a reason. → ADR 0198',
      '  **Affects:** `stitchkit/tools` mountAgent(lifecycle)',
    ].join('\n');
    const tree = (changelog: string) =>
      treeOf({
        'packages/core/package.json': JSON.stringify({
          version: '0.999.0',
          exports: { './tools': {} },
        }),
        'CHANGELOG.md': changelog,
        'docs/guide/upgrading.md': MIGRATION,
        'docs/guide/getting-started.md': GUIDE,
      });
    const commit = { sha: SHA, subject: 'release(train): a thing in 0.999.0' };

    test('one stable-breaking minor in the week passes', async () => {
      const changelog = [
        '## [0.999.0] — 2026-10-20',
        '',
        breaking(STABLE_ENTRY),
        '',
        '## [0.998.0] — 2026-10-12',
        '',
        breaking(STABLE_ENTRY),
      ].join('\n');
      const validated = await validateReleaseCommit(root, commit, {
        read: tree(changelog),
      });
      expect(validated.version).toBe('0.999.0');
    });

    test('a second stable-breaking minor within seven days passes metadata validation', async () => {
      const changelog = [
        '## [0.999.0] — 2026-10-18',
        '',
        breaking(STABLE_ENTRY),
        '',
        '## [0.998.0] — 2026-10-12',
        '',
        breaking(STABLE_ENTRY),
      ].join('\n');
      await expect(
        validateReleaseCommit(root, commit, { read: tree(changelog) }),
      ).resolves.toMatchObject({ target: 'core', version: '0.999.0' });
    });

    test('an entry that does not lead with its entrypoint is refused', async () => {
      const changelog = [
        '## [0.999.0] — 2026-10-18',
        '',
        breaking('- **Something moved**'),
      ].join('\n');
      await expect(
        validateReleaseCommit(root, commit, { read: tree(changelog) }),
      ).rejects.toThrow(/does not start with the entrypoint/);
    });
  });

  describe('every breaking item names what it touches', () => {
    const tree = (item: string) =>
      treeOf({
        'packages/core/package.json': JSON.stringify({
          version: '0.999.0',
          exports: { '.': {}, './live': {} },
        }),
        'CHANGELOG.md': [
          '## [0.999.0] — 2026-10-20',
          '',
          SUMMARY,
          '',
          BREAKING,
          '',
          '**Who must act:** callers of the moved thing.',
          '',
          item,
        ].join('\n'),
        'docs/guide/upgrading.md': ['## Released migration: 0.999.0', '', 'Do it.'].join(
          '\n',
        ),
        'docs/guide/getting-started.md':
          '| `stitchkit/live` | browser **and** server | evolving | watched reads |',
      });
    const commit = { sha: SHA, subject: 'release(train): a thing in 0.999.0' };
    const entry = '- `stitchkit/live` — **a read moved**, because a reason.';

    test('an item without an Affects line is refused, naming the item', async () => {
      await expect(
        validateReleaseCommit(root, commit, { read: tree(entry) }),
      ).rejects.toThrow(
        /0\.999\.0: breaking item "- `stitchkit\/live` — \*\*a read moved\*\*, because a reason\." has no "\*\*Affects:\*\*" line/,
      );
    });

    test('a malformed Affects line is refused with the part that is wrong', async () => {
      await expect(
        validateReleaseCommit(root, commit, {
          read: tree(`${entry}\n  **Affects:** createLiveState`),
        }),
      ).rejects.toThrow(
        /malformed "\*\*Affects:\*\*" line: "createLiveState" does not start with/,
      );
    });

    test('a star or plus bullet still needs its line, and a section without items is refused', async () => {
      await expect(
        validateReleaseCommit(root, commit, { read: tree(entry.replace(/^- /, '* ')) }),
      ).rejects.toThrow(/has no "\*\*Affects:\*\*" line/);
      await expect(
        validateReleaseCommit(root, commit, { read: tree(entry.replace(/^- /, '+ ')) }),
      ).rejects.toThrow(/has no "\*\*Affects:\*\*" line/);
      await expect(
        validateReleaseCommit(root, commit, {
          read: tree('The live read moved, because a reason.'),
        }),
      ).rejects.toThrow(/section has no items/);
    });

    test('two Affects lines are refused, not reduced to the first', async () => {
      await expect(
        validateReleaseCommit(root, commit, {
          read: tree(
            `${entry}\n  **Affects:** \`stitchkit/live\` createLiveState\n  **Affects:** \`stitchkit\` ApiError`,
          ),
        }),
      ).rejects.toThrow(/carries 2 "\*\*Affects:\*\*" lines/);
    });

    test('an entrypoint the package does not export is refused unless it is removed (*)', async () => {
      await expect(
        validateReleaseCommit(root, commit, {
          read: tree(`${entry}\n  **Affects:** \`stitchkit/lvie\` createLiveState`),
        }),
      ).rejects.toThrow(
        /names `stitchkit\/lvie` in its "\*\*Affects:\*\*" line, which packages\/core\/package.json does not export/,
      );
      await expect(
        validateReleaseCommit(root, commit, {
          read: tree(`${entry}\n  **Affects:** \`stitchkit/lvie\` behaviour`),
        }),
      ).rejects.toThrow(/does not export/);
    });

    test('names, behaviour and a removed leaf are each accepted', async () => {
      for (const line of [
        '`stitchkit/live` createLiveState(maxSubscribers), LiveStateSnapshot',
        '`stitchkit/live` behaviour',
        '`stitchkit/live-old` *',
        '`stitchkit/live`, `stitchkit` createLiveState; `stitchkit/live` behaviour',
      ]) {
        await expect(
          validateReleaseCommit(root, commit, {
            read: tree(`${entry}\n  **Affects:** ${line}`),
          }),
        ).resolves.toMatchObject({ version: '0.999.0' });
      }
    });
  });
});

describe("a release commit: the starter's migrations, producers and the last real release", () => {
  test('end-to-end validateReleaseCommit enforces public-surface-producers.json when a type lacks its producer', async () => {
    const commit = { sha: SHA, subject: 'release(train): a thing in 0.999.0' };
    const entry = '- `stitchkit/live` — **a read moved**, because a reason.';
    const producerTree = (affects: string) =>
      treeOf({
        'packages/core/package.json': JSON.stringify({
          version: '0.999.0',
          exports: { '.': {}, './live': {} },
        }),
        'packages/core/tests/fixtures/public-surface-producers.json': JSON.stringify({
          'stitchkit/live': {
            LiveStateSnapshot: ['createLiveState'],
          },
        }),
        'CHANGELOG.md': [
          '## [0.999.0] — 2026-10-20',
          '',
          SUMMARY,
          '',
          BREAKING,
          '',
          '**Who must act:** callers of LiveStateSnapshot.',
          '',
          `${entry}\n  **Affects:** ${affects}`,
        ].join('\n'),
        'docs/guide/upgrading.md': ['## Released migration: 0.999.0', '', 'Do it.'].join(
          '\n',
        ),
        'docs/guide/getting-started.md':
          '| `stitchkit/live` | browser **and** server | evolving | watched reads |',
      });

    await expect(
      validateReleaseCommit(root, commit, {
        read: producerTree('`stitchkit/live` LiveStateSnapshot'),
      }),
    ).rejects.toThrow(/createLiveState/);

    await expect(
      validateReleaseCommit(root, commit, {
        read: producerTree('`stitchkit/live` LiveStateSnapshot, createLiveState'),
      }),
    ).resolves.toMatchObject({ version: '0.999.0' });
  });
  test('a starter release refuses unmarked migrations and unknown core versions in UPGRADING.md', async () => {
    const starterCommit = {
      sha: SHA,
      subject: 'release(train): update starter in 0.6.24',
    };
    const starterTree = (upgrading: string) =>
      treeOf({
        'release-train.json': JSON.stringify({
          schemaVersion: 1,
          releases: [{ target: 'create-stitchkit', version: '0.6.24' }],
        }),
        'packages/core/package.json': '{"version":"0.126.0"}',
        'CHANGELOG.md': '## [0.126.0] - 2026-11-20\n\n### Added\n\n- A core feature.\n',
        'packages/create-stitchkit/package.json': '{"version":"0.6.24"}',
        'packages/create-stitchkit/CHANGELOG.md':
          '## [0.6.24] - 2026-11-23\n\n### Added\n\n- A starter update with substance.\n',
        'packages/create-stitchkit/UPGRADING.md': upgrading,
      });
    const run = (body: string) =>
      validateReleaseCommit(root, starterCommit, {
        checkStarterLockfile: false,
        read: starterTree(`## Released migration: 0.6.24\n\n### rename\n\n${body}\n`),
      });

    await expect(run('No marker here.')).rejects.toThrow(/must start with/);
    await expect(run('**With stitchkit 0.999.0.** Missing.')).rejects.toThrow(
      /references stitchkit 0\.999\.0/,
    );
    await expect(run('**With stitchkit 0.126.0.** Good.')).resolves.toMatchObject({
      target: 'create-stitchkit',
      version: '0.6.24',
    });
  });

  test('the release commit this repository last made passes it', async () => {
    // Not a synthetic tree: the real one, read out of the real commit. Skipped
    // rather than silently passed when HEAD is an ordinary commit — a test that
    // returns early looks exactly like a test that checked something.
    const subject = (await Bun.$`git -C ${root} log -1 --format=%s HEAD`.text()).trim();
    if (!isReleaseCommitSubject(subject)) {
      expect(isReleaseCommitSubject(subject)).toBe(false);
      return;
    }
    const sha = (await Bun.$`git -C ${root} rev-parse HEAD`.text()).trim();
    // A historical release commit must keep validating after newer versions
    // appear on npm. Its mutable registry gate was answered before tagging;
    // this assertion checks the immutable metadata carried by the commit.
    const validated = await validateReleaseCommit(
      root,
      { sha, subject },
      { checkStarterLockfile: false },
    );
    const manifest: unknown = JSON.parse(
      await Bun.$`git -C ${root} show ${sha}:${validated.packageDir}/package.json`.text(),
    );
    expect(validated.version).toBe(
      typeof manifest === 'object' && manifest !== null
        ? Reflect.get(manifest, 'version')
        : null,
    );
  });
});
