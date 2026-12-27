import { describe, expect, test } from 'bun:test';
import {
  fixedItems,
  leadingEntrypoints,
  planFixes,
  planUpgrade,
  renderUpgradePlan,
} from '../src/internal/upgrade-plan';

const changelog = `# Changelog

## [0.3.0] — 2026-01-03

### ⚠️ Breaking changes

**Who must act:** users of oldThing.

- Rename oldThing to newThing.

### Added

- New thing.

## [0.2.1] — 2026-01-02

### Fixed

- Safe fix.

## [0.2.0] — 2026-01-01

### ⚠️ Breaking changes

**Who must act:** anyone implementing Foo,
and anyone reading Bar.

- Foo gained a field.

## [0.1.0] — 2025-12-31
`;

describe('upgrade plan', () => {
  test('selects only crossed breaking releases and orders them ascending', () => {
    const plan = planUpgrade(changelog, '0.1.0', '0.3.0');
    expect(plan.map(({ version }) => version)).toEqual(['0.2.0', '0.3.0']);
    expect(plan[0]?.whoMustAct).toBe('anyone implementing Foo, and anyone reading Bar.');
  });

  test('excludes the installed version and additive releases', () => {
    expect(planUpgrade(changelog, '0.2.0', '0.2.1')).toEqual([]);
  });

  test('renders one executable range document', () => {
    const rendered = renderUpgradePlan(
      planUpgrade(changelog, '0.1.0', '0.2.0'),
      '0.1.0',
      '0.2.0',
    );
    expect(rendered).toContain('# StitchKit upgrade 0.1.0 → 0.2.0');
    expect(rendered).toContain('Foo gained a field');
  });

  test('rejects backwards and malformed ranges', () => {
    expect(() => planUpgrade(changelog, '0.3.0', '0.2.0')).toThrow('must increase');
    expect(() => planUpgrade(changelog, 'latest', '0.3.0')).toThrow('exact semver');
  });

  test('a build before its release is planned with what is not released yet', () => {
    const unreleased = changelog.replace(
      '# Changelog\n',
      `# Changelog

## [Unreleased]

### ⚠️ Breaking changes

**Who must act:** users of newThing.

- newThing takes one object.

### Fixed

- \`stitchkit/cli\` — a fix to come.
  **Affects:** \`stitchkit/cli\` behaviour
`,
    );
    const versions = (from: string, to: string) =>
      planUpgrade(unreleased, from, to).map(({ version }) => version);
    const build = '0.4.0-dev.sda9de535de47';
    expect(versions('0.2.0', build)).toEqual(['0.3.0', build]);
    expect(planUpgrade(unreleased, '0.3.0', build)[0]?.items[0]?.title).toBe(
      'newThing takes one object.',
    );
    expect(planFixes(unreleased, '0.3.0', build).declared[0]?.version).toBe(build);
    // A release never lists what came after it.
    expect(versions('0.2.0', '0.3.0')).toEqual(['0.3.0']);
    // Two builds before one release have no order, so both directions show the whole of it.
    expect(versions('0.4.0-dev.sb', '0.4.0-dev.sa')).toEqual(['0.4.0-dev.sa']);
    expect(() => versions('0.4.0', build)).toThrow('must increase');
    expect(() => versions(build, build)).toThrow('must increase');
  });

  test('from a build to its release crosses that release', () => {
    expect(
      planUpgrade(changelog, '0.3.0-dev.s1', '0.3.0').map(({ version }) => version),
    ).toEqual(['0.3.0']);
    // The section is already named, as in an archive made between the notes and the release.
    expect(
      planUpgrade(changelog, '0.2.1', '0.3.0-dev.s1').map(({ version }) => version),
    ).toEqual(['0.3.0']);
  });

  test('plans two known ranges from the repository changelog', async () => {
    const real = await Bun.file(new URL('../../../CHANGELOG.md', import.meta.url)).text();
    expect(planUpgrade(real, '0.79.0', '0.80.1').map(({ version }) => version)).toEqual([
      '0.80.0',
    ]);
    const long = planUpgrade(real, '0.72.1', '0.80.1').map(({ version }) => version);
    expect(long[0]).toBe('0.73.0');
    expect(long.at(-1)).toBe('0.80.0');
    expect(
      planUpgrade(real, '0.52.0', '0.80.1').some(({ version }) => version === '0.62.0'),
    ).toBe(true);
  });
});

describe('the entrypoints an item leads with', () => {
  test('a run of backticked entrypoints is read whatever joins it, and stops at the first non-entrypoint', () => {
    expect(
      leadingEntrypoints(
        '- `stitchkit` `stitchkit/http` `stitchkit/testing` every other timer option follows the rule',
      ),
    ).toEqual(['stitchkit', 'stitchkit/http', 'stitchkit/testing']);
    expect(
      leadingEntrypoints(
        '- `stitchkit/tools`, `stitchkit/cli` and `stitchkit/live` + `stitchkit-tui`',
      ),
    ).toEqual(['stitchkit/tools', 'stitchkit/cli', 'stitchkit/live', 'stitchkit-tui']);
    expect(leadingEntrypoints('- `stitchkit/files` `readDirectory` now refuses')).toEqual(
      ['stitchkit/files'],
    );
    expect(
      leadingEntrypoints('- `stitchkit/files`  `stitchkit/tools` two spaces'),
    ).toEqual(['stitchkit/files']);
  });

  test('a fix title drops the leading run whatever joins it', () => {
    const [fix] = fixedItems(
      '0.2.0',
      '### Fixed\n\n- `stitchkit` `stitchkit/http` a retry pause stays under the ceiling.\n  **Affects:** `stitchkit` behaviour; `stitchkit/http` behaviour\n',
    );
    expect(fix?.entrypoints).toEqual(['stitchkit', 'stitchkit/http']);
    expect(fix?.title).toBe('a retry pause stays under the ceiling');
  });
});

describe('the breaking heading', () => {
  test('a heading the release gate accepts is one the plan finds', () => {
    for (const heading of [
      '### ⚠️ Breaking changes',
      '### ⚠ Breaking changes',
      '###  ⚠️  Breaking changes (0.5)',
    ]) {
      const document = `# Changelog\n\n## [0.2.0] — 2026-01-01\n\n${heading}\n\n**Who must act:** everyone.\n\n- Foo changed.\n\n## [0.1.0] — 2025-12-31\n`;
      const plan = planUpgrade(document, '0.1.0', '0.2.0');
      expect(plan.map(({ version }) => version)).toEqual(['0.2.0']);
      expect(plan[0]?.whoMustAct).toBe('everyone.');
    }
  });

  test('supports leading summary, #### Area subheadings, indented sub-bullets, and 4-space indented fences', () => {
    const structured = [
      '# Changelog',
      '',
      '## [0.139.0] - 2026-12-06',
      '',
      'Adopt summary paragraphs and area-grouped changelog bullets.',
      '',
      '### ⚠️ Breaking changes',
      '',
      '**Who must act:** projects calling `mountAgent` or `createServer`.',
      '#### Tools',
      '',
      '- `stitchkit/tools` — remove legacy lifecycle flag:',
      '  - **Previously:** `mountAgent` accepted `lifecycle`.',
      '  - **Now:** configure tool access directly:',
      '    ```md',
      '    ## [9.9.9] - 2099-01-01',
      '    ### Added',
      '    **Affects:** `stitchkit/fake` FakeSymbol',
      '    ```',
      '  **Affects:** `stitchkit/tools` mountAgent(lifecycle)',
      '',
      '#### Server',
      '',
      '- `stitchkit/server` — require explicit trust fence host list:',
      '  - Empty host lists now fail startup.',
      '  **Affects:** `stitchkit/server` createServer',
      '',
      '### Fixed',
      '',
      '#### Process',
      '',
      '- `stitchkit/process` — stop child process groups deterministically:',
      '  - Reap descendants on owner loss without leaking orphan PIDs.',
      '  **Affects:** `stitchkit/process` runNativeCommand',
      '',
      '## [0.138.0] - 2026-12-05',
      '',
      '### Added',
      '',
      '- Prior release.',
      '',
    ].join('\n');

    const plan = planUpgrade(structured, '0.138.0', '0.139.0');
    expect(plan).toHaveLength(1);
    expect(plan[0]?.whoMustAct).toBe('projects calling `mountAgent` or `createServer`.');
    expect(
      plan[0]?.items.map((item) => ({
        title: item.title,
        entrypoints: item.entrypoints,
      })),
    ).toEqual([
      {
        title: '`stitchkit/tools` — remove legacy lifecycle flag',
        entrypoints: ['stitchkit/tools'],
      },
      {
        title: '`stitchkit/server` — require explicit trust fence host list',
        entrypoints: ['stitchkit/server'],
      },
    ]);
    expect(plan[0]?.items[0]?.affects).toEqual([
      {
        entrypoint: 'stitchkit/tools',
        kind: 'symbols',
        symbols: [{ name: 'mountAgent', qualifier: 'lifecycle' }],
      },
    ]);
    expect(plan[0]?.items[1]?.affects).toEqual([
      {
        entrypoint: 'stitchkit/server',
        kind: 'symbols',
        symbols: [{ name: 'createServer' }],
      },
    ]);

    const fixes = fixedItems('0.139.0', structured.split('## [0.138.0]')[0] ?? '');
    expect(fixes).toHaveLength(1);
    expect(fixes[0]?.title).toBe('stop child process groups deterministically');
    expect(fixes[0]?.affects).toEqual([
      {
        entrypoint: 'stitchkit/process',
        kind: 'symbols',
        symbols: [{ name: 'runNativeCommand' }],
      },
    ]);
  });

  test('stops Who must act before indented bullets and ignores nested/fenced fake delimiters', () => {
    const changelog = [
      '## [0.140.0] - 2026-12-07',
      '',
      '### ⚠️ Breaking changes',
      '',
      '**Who must act:** callers of `runNativeCommand`.',
      '  - indented follow-up note outside audience block',
      '',
      '- `stitchkit/process` — tighten spawn guard:',
      '  ```md',
      '      ```',
      '  **Who must act:** fake audience inside code fence',
      '  ```',
      '  **Affects:** `stitchkit/process` runNativeCommand',
      '',
      '## [0.139.0] - 2026-12-06',
      '',
      '### Fixed',
      '',
      '- Prior release.',
      '',
    ].join('\n');

    const plan = planUpgrade(changelog, '0.139.0', '0.140.0');
    expect(plan).toHaveLength(1);
    expect(plan[0]?.whoMustAct).toBe('callers of `runNativeCommand`.');
    expect(plan[0]?.items[0]?.whoMustAct).toBe('callers of `runNativeCommand`.');
  });
});
