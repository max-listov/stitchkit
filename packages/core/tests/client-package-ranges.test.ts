import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { chmod, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  buildClientPackage,
  ClientPackageError,
} from '../src/entrypoints/files/packaging';
import {
  hasPrereleaseComparatorForBase,
  parsePrereleaseBase,
  planAllowPrerelease,
  proveRanges,
} from '../src/files/client-package-ranges';
import {
  clientPackageOptions,
  createClientProject,
  installConsumer,
  writeFiles,
} from './support/client-package-fixture';
import { reapAfterEachTest } from './support/process-reaper';

reapAfterEachTest();

const NAME = '@example/control-client';
const temporary: string[] = [];
let project: string;
let tarball: string;

async function installFakeExternal(
  root: string,
  name: string,
  version: string,
): Promise<void> {
  await writeFiles(root, {
    [`node_modules/${name}/package.json`]: JSON.stringify({
      name,
      version,
      type: 'module',
      exports: { '.': { types: './index.d.ts', default: './index.js' } },
    }),
    [`node_modules/${name}/index.js`]: 'export const marker = 1;\n',
    [`node_modules/${name}/index.d.ts`]: 'export declare const marker: number;\n',
  });
}

async function refusalOf(build: Promise<unknown>): Promise<ClientPackageError> {
  const error = await build.catch((caught: unknown) => caught);
  if (!(error instanceof ClientPackageError)) {
    throw new Error(`expected a ClientPackageError, got ${String(error)}`);
  }
  return error;
}

beforeAll(async () => {
  project = await createClientProject('extensionless');
  temporary.push(project);
  tarball = join(project, 'dist/example-control-client-1.4.0.tgz');
  await writeFiles(project, {
    'src/client/uses-kit.ts':
      "import { marker } from '@example/kit';\nexport const readMarker = (): number => marker;\n",
    'src/client/uses-two.ts':
      "import { marker as a } from '@example/kit';\n" +
      "import { marker as b } from '@example/other';\n" +
      'export const readSum = (): number => a + b;\n',
  });
});

afterAll(async () => {
  for (const directory of temporary)
    await rm(directory, { recursive: true, force: true });
});

describe('client package prerelease range helpers', () => {
  test('parsePrereleaseBase accepts strict SemVer 2.0.0 prereleases and rejects everything else', () => {
    expect(parsePrereleaseBase('0.145.2-dev.s0252e04e0f1e')).toBe('0.145.2');
    expect(parsePrereleaseBase('0.145.2-0')).toBe('0.145.2');
    expect(parsePrereleaseBase('0.145.2-01a')).toBe('0.145.2');
    expect(parsePrereleaseBase('1.2.3-dev.1+build.5')).toBe('1.2.3');
    expect(parsePrereleaseBase('0.0.0-alpha-1.0')).toBe('0.0.0');

    for (const value of [
      '0.145.2',
      '0.145.2+build.1',
      '0.145.2-01',
      '0.145.2-dev.01',
      '01.0.0-dev.1',
      '0.145.2-',
      '0.145.2-a..b',
      '0.145.2-a+',
      'v0.145.2-dev.1',
      'not-a-version',
    ]) {
      expect(parsePrereleaseBase(value)).toBeUndefined();
    }
  });

  test('hasPrereleaseComparatorForBase matches only explicit prerelease comparators on the same tuple', () => {
    for (const [range, base] of [
      ['^0.145.2-rc.2', '0.145.2'],
      ['>= 0.145.2-rc.2', '0.145.2'],
      ['^ 0.145.2-rc.2', '0.145.2'],
      ['~ 0.145.2-rc.2', '0.145.2'],
      ['= 0.145.2-rc.2', '0.145.2'],
      ['==0.145.2-rc.2', '0.145.2'],
      ['v0.145.2-rc.2', '0.145.2'],
      ['>=V0.145.2-rc.2,<0.146.0', '0.145.2'],
      ['0.145.2-rc.2+build.1', '0.145.2'],
      ['^0.145.2-rc.2 || ^0.145.0', '0.145.2'],
      ['^0.145.2-rc.2 || ', '0.145.2'],
      ['1.0.0-rc.1 - 2.0.0', '1.0.0'],
      ['1.0.0 - 1.2.3-rc.1', '1.2.3'],
      ['>=0.145.02-rc.2', '0.145.2'],
      ['^0.145.02-rc.2', '0.145.2'],
      ['=00.145.2-rc.2', '0.145.2'],
      ['00.0145.02-rc.2 - 1.0.0', '0.145.2'],
    ] as const) {
      expect(hasPrereleaseComparatorForBase(range, base)).toBe(true);
    }

    for (const [range, base] of [
      ['^0.145.0', '0.145.2'],
      ['^0.145.2', '0.145.2'],
      ['~0.145.2', '0.145.2'],
      ['0.145.2', '0.145.2'],
      ['>=0.145.2', '0.145.2'],
      ['<0.146.0', '0.146.0'],
      ['1.0.0 - 2.0.0', '1.0.0'],
      ['1.0.0 - 2.0.0', '2.0.0'],
      ['0.145.2+build.1', '0.145.2'],
      ['1.0.0+0.145.2-rc.1', '0.145.2'],
      ['10.145.2-rc.1', '0.145.2'],
      ['^0.145.2-rc.2', '0.145.3'],
      ['x', '0.145.2'],
      ['*', '0.145.2'],
    ] as const) {
      expect(hasPrereleaseComparatorForBase(range, base)).toBe(false);
    }
  });

  test('planAllowPrerelease accepts undefined and empty arrays, and rejects invalid entries', () => {
    const external = new Set(['@example/kit']);
    expect([...planAllowPrerelease(undefined, external)]).toEqual([]);
    expect([...planAllowPrerelease([], external)]).toEqual([]);
    expect([...planAllowPrerelease(['@example/kit'], external)]).toEqual([
      '@example/kit',
    ]);

    for (const bad of [
      ['@example/missing'],
      ['@example/kit', '@example/kit'],
      ['toString'],
      ['constructor'],
      [123],
      [null],
      [Symbol('kit')],
      [1n],
      [Object.assign(Object.create(null), { n: 1n })],
      [
        {
          n: 1n,
          [Symbol.toPrimitive]() {
            throw new RangeError('boom');
          },
        },
      ],
      new Array(1),
      '@example/kit',
      true,
      {},
    ]) {
      expect(() =>
        // @ts-expect-error a value the type refuses, handed over to see it refused at run time
        planAllowPrerelease(bad, external),
      ).toThrow(/proof\.allowPrerelease/);
      expect(() =>
        // @ts-expect-error a value the type refuses, handed over to see it refused at run time
        planAllowPrerelease(bad, external),
      ).toThrow(TypeError);
    }
  });

  test('proveRanges short-circuits empty externals and rejects mismatched result counts', async () => {
    const empty = await proveRanges({
      options: { ...clientPackageOptions(project), peerDependencies: {} },
      step: { timeoutMs: 5_000 },
      tools: {
        bun: join(project, 'never-run-bun'),
        node: 'node',
        tsc: { executable: 'tsc' },
      },
      consumer: project,
      staged: project,
      tarball,
      externals: new Map(),
      root: project,
      exportedFiles: new Map(),
      allowPrerelease: new Set(),
    });
    expect(empty).toEqual({});

    const fakeConsumer = join(project, 'fake-range-consumer');
    await installFakeExternal(fakeConsumer, '@example/kit', '1.0.0');
    const shortBun = join(project, 'short-range-bun');
    await writeFile(shortBun, '#!/bin/sh\nprintf "[]"\n');
    await chmod(shortBun, 0o755);
    const mismatch = await refusalOf(
      proveRanges({
        options: {
          ...clientPackageOptions(project),
          peerDependencies: { '@example/kit': '^1.0.0' },
        },
        step: { timeoutMs: 5_000 },
        tools: { bun: shortBun, node: 'node', tsc: { executable: 'tsc' } },
        consumer: fakeConsumer,
        staged: fakeConsumer,
        tarball,
        externals: new Map(),
        root: project,
        exportedFiles: new Map(),
        allowPrerelease: new Set(),
      }),
    );
    expect(mismatch.reason).toBe('install');
    expect(mismatch.message).toContain('0 results for 1 checks');
  });
});

describe('buildClientPackage proof.allowPrerelease', () => {
  test('invalid proof.allowPrerelease throws TypeError before running bun or deleting an existing archive', async () => {
    const sentinel = join(project, 'bun-was-called');
    const fakeBun = join(project, 'marker-bun');
    await writeFile(
      fakeBun,
      `#!/bin/sh\necho called > ${JSON.stringify(sentinel)}\nexit 9\n`,
    );
    await chmod(fakeBun, 0o755);
    await writeFiles(project, {
      'dist/example-control-client-1.4.0.tgz': 'prior-archive',
    });
    await rm(sentinel, { force: true });

    for (const allowPrerelease of [
      ['@example/unknown'],
      ['zod', 'zod'],
      ['toString'],
      [Symbol('zod')],
      'zod',
    ]) {
      await expect(
        buildClientPackage({
          ...clientPackageOptions(project),
          executables: { bun: fakeBun },
          // @ts-expect-error a value the type refuses, handed over to see it refused at run time
          proof: { allowPrerelease },
        }),
      ).rejects.toThrow(TypeError);
    }
    expect(existsSync(sentinel)).toBe(false);
    expect(await readFile(tarball, 'utf8')).toBe('prior-archive');
  });

  test('proof.allowPrerelease admits matching prerelease base releases for peers and dependencies while preserving strict defaults', async () => {
    const base = {
      ...clientPackageOptions(project),
      entries: { '.': join(project, 'src/client/uses-kit.ts') },
    };
    await installFakeExternal(project, '@example/kit', '0.145.2-dev.s0252e04e0f1e');

    // Without the flag, and with an empty array, a prerelease is refused and hints when base fits.
    await writeFiles(project, {
      'dist/example-control-client-1.4.0.tgz': 'stale-archive',
    });
    for (const proof of [undefined, { allowPrerelease: [] }]) {
      const refusal = await refusalOf(
        buildClientPackage({
          ...base,
          peerDependencies: { '@example/kit': '^0.145.0' },
          ...(proof ? { proof } : {}),
        }),
      );
      expect(refusal.reason).toBe('peer-range');
      expect(refusal.details).toEqual({
        package: '@example/kit',
        range: '^0.145.0',
        installed: '0.145.2-dev.s0252e04e0f1e',
      });
      expect(refusal.message).toContain('proof.allowPrerelease');
      expect(existsSync(tarball)).toBe(false);
    }

    // Matching ranges across peerDependencies and dependencies pass and keep declared range in manifest.
    for (const range of [
      '^0.145.0',
      '^0.145.2',
      '~0.145.2',
      '0.145.2',
      '>=0.145.2',
      '>=0.143.0 <1.0.0',
    ]) {
      const built = await buildClientPackage({
        ...base,
        peerDependencies: { '@example/kit': range },
        proof: { allowPrerelease: ['@example/kit'] },
      });
      expect(built.proof.externals).toEqual({
        '@example/kit': '0.145.2-dev.s0252e04e0f1e',
      });
      if (range === '^0.145.0') {
        const peerConsumer = await installConsumer({
          [NAME]: `file:${built.tarball}`,
          '@example/kit': `file:${join(project, 'node_modules/@example/kit')}`,
        });
        temporary.push(peerConsumer);
        const peerManifest = JSON.parse(
          await readFile(
            join(peerConsumer, 'node_modules', NAME, 'package.json'),
            'utf8',
          ),
        );
        expect(peerManifest.peerDependencies).toEqual({ '@example/kit': '^0.145.0' });
      }
    }

    const builtDep = await buildClientPackage({
      ...base,
      peerDependencies: {},
      dependencies: { '@example/kit': '^0.145.0' },
      proof: { allowPrerelease: ['@example/kit'] },
    });
    expect(builtDep.proof.externals).toEqual({
      '@example/kit': '0.145.2-dev.s0252e04e0f1e',
    });
    const consumer = await installConsumer(
      { [NAME]: `file:${builtDep.tarball}` },
      { '@example/kit': `file:${join(project, 'node_modules/@example/kit')}` },
    );
    temporary.push(consumer);
    const manifest = JSON.parse(
      await readFile(join(consumer, 'node_modules', NAME, 'package.json'), 'utf8'),
    );
    expect(manifest.dependencies).toEqual({ '@example/kit': '^0.145.0' });

    // A 0.x caret does not include a higher minor: 0.145.2 is outside ^0.143.0 even with the flag.
    expect(existsSync(tarball)).toBe(true);
    const caretNoFlag = await refusalOf(
      buildClientPackage({
        ...base,
        peerDependencies: { '@example/kit': '^0.143.0' },
      }),
    );
    expect(caretNoFlag.reason).toBe('peer-range');
    expect(caretNoFlag.message).not.toContain('proof.allowPrerelease');
    expect(existsSync(tarball)).toBe(false);

    const caretWithFlag = await refusalOf(
      buildClientPackage({
        ...base,
        peerDependencies: { '@example/kit': '^0.143.0' },
        proof: { allowPrerelease: ['@example/kit'] },
      }),
    );
    expect(caretWithFlag.reason).toBe('peer-range');
    expect(caretWithFlag.message).not.toContain('proof.allowPrerelease');
    expect(existsSync(tarball)).toBe(false);

    // 1.x prerelease with build metadata passes ^1.0.0.
    await installFakeExternal(project, '@example/kit', '1.2.3-dev.1+build.5');
    const builtMajor = await buildClientPackage({
      ...base,
      peerDependencies: { '@example/kit': '^1.0.0' },
      proof: { allowPrerelease: ['@example/kit'] },
    });
    expect(builtMajor.proof.externals).toEqual({ '@example/kit': '1.2.3-dev.1+build.5' });

    // Explicit prerelease comparator on the same tuple is not bypassed, including with `||` or leading zeroes.
    await installFakeExternal(project, '@example/kit', '0.145.2-rc.1');
    for (const range of [
      '^0.145.2-rc.2',
      '^0.145.2-rc.2 || ^0.145.0',
      '>=0.145.02-rc.2',
    ]) {
      const noFlag = await refusalOf(
        buildClientPackage({ ...base, peerDependencies: { '@example/kit': range } }),
      );
      expect(noFlag.reason).toBe('peer-range');
      expect(noFlag.message).not.toContain('proof.allowPrerelease');
      expect(existsSync(tarball)).toBe(false);
      const withFlag = await refusalOf(
        buildClientPackage({
          ...base,
          peerDependencies: { '@example/kit': range },
          proof: { allowPrerelease: ['@example/kit'] },
        }),
      );
      expect(withFlag.reason).toBe('peer-range');
      expect(withFlag.message).not.toContain('proof.allowPrerelease');
      expect(existsSync(tarball)).toBe(false);
    }

    // Prerelease comparator on a different tuple does not block matching by base release.
    await installFakeExternal(project, '@example/kit', '0.145.3-dev.1');
    await expect(
      buildClientPackage({
        ...base,
        peerDependencies: { '@example/kit': '^0.145.2-rc.2' },
        proof: { allowPrerelease: ['@example/kit'] },
      }),
    ).resolves.toMatchObject({ tarball });

    // Hyphen range and base-release semantics (distinct from node-semver includePrerelease).
    await installFakeExternal(project, '@example/kit', '1.0.0-dev.1');
    await expect(
      buildClientPackage({
        ...base,
        peerDependencies: { '@example/kit': '1.0.0 - 2.0.0' },
        proof: { allowPrerelease: ['@example/kit'] },
      }),
    ).resolves.toMatchObject({ tarball });

    // Incompatible prereleases, invalid prereleases and incompatible stable releases stay refused.
    for (const [version, range] of [
      ['0.144.9-dev.abc', '^0.145.0'],
      ['0.146.0-dev.abc', '^0.145.0'],
      ['0.146.0-dev.abc', '<0.146.0'],
      ['0.145.2-dev.abc', '<0.145.2'],
      ['0.142.9-dev.abc', '>=0.143.0 <1.0.0'],
      ['1.0.0-rc.0', '1.0.0-rc.1 - 2.0.0'],
      ['1.2.3-rc.2', '1.0.0 - 1.2.3-rc.1'],
      ['0.142.9', '^0.143.0'],
      ['1.0.0', '^0.143.0'],
      ['0.145.2+build.1', '^0.143.0'],
      ['0.145.2-01', '^0.145.0'],
    ] as const) {
      await installFakeExternal(project, '@example/kit', version);
      const refusal = await refusalOf(
        buildClientPackage({
          ...base,
          peerDependencies: { '@example/kit': range },
          proof: { allowPrerelease: ['@example/kit'] },
        }),
      );
      expect(refusal.reason).toBe('peer-range');
      expect(refusal.details).toEqual({
        package: '@example/kit',
        range,
        installed: version,
      });
      expect(refusal.message).not.toContain('proof.allowPrerelease');
      expect(existsSync(tarball)).toBe(false);
    }
  }, 180_000);

  test('proof.allowPrerelease is scoped to named packages and snapshotted at call time', async () => {
    await installFakeExternal(project, '@example/kit', '0.145.2-dev.s0252e04e0f1e');
    await installFakeExternal(project, '@example/other', '1.2.3-dev.1');

    const refusal = await refusalOf(
      buildClientPackage({
        ...clientPackageOptions(project),
        entries: { '.': join(project, 'src/client/uses-two.ts') },
        peerDependencies: { '@example/kit': '^0.145.0', '@example/other': '^1.0.0' },
        proof: { allowPrerelease: ['@example/kit'] },
      }),
    );
    expect(refusal.reason).toBe('peer-range');
    expect(refusal.details.package).toBe('@example/other');
    expect(refusal.message).toContain('"@example/other"');
    expect(refusal.message).toContain('proof.allowPrerelease');
    expect(existsSync(tarball)).toBe(false);

    // Mutating the array or proof object right after calling buildClientPackage has no effect.
    const list = ['@example/kit'];
    const proof = { allowPrerelease: list };
    const allowedBuild = buildClientPackage({
      ...clientPackageOptions(project),
      entries: { '.': join(project, 'src/client/uses-kit.ts') },
      peerDependencies: { '@example/kit': '^0.145.0' },
      proof,
    });
    list.length = 0;
    proof.allowPrerelease = [];
    const built = await allowedBuild;
    expect(built.proof.externals).toEqual({
      '@example/kit': '0.145.2-dev.s0252e04e0f1e',
    });

    const deniedList: string[] = [];
    const deniedBuild = buildClientPackage({
      ...clientPackageOptions(project),
      entries: { '.': join(project, 'src/client/uses-kit.ts') },
      peerDependencies: { '@example/kit': '^0.145.0' },
      proof: { allowPrerelease: deniedList },
    });
    deniedList.push('@example/kit');
    const denied = await refusalOf(deniedBuild);
    expect(denied.reason).toBe('peer-range');
    expect(existsSync(tarball)).toBe(false);
  }, 180_000);
});
