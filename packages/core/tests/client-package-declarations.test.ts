import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import {
  chmod,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { z } from 'zod';
import { buildClientPackage } from '../src/files/client-package';
import { ClientPackageError } from '../src/files/client-package-contract';
import {
  clientPackageOptions,
  createClientProject,
  TSC,
  writeFiles,
} from './support/client-package-fixture';
import { reapAfterEachTest } from './support/process-reaper';

reapAfterEachTest();

const temporary: string[] = [];

afterAll(async () => {
  for (const directory of temporary)
    await rm(directory, { recursive: true, force: true });
});

function addedRootEntries(before: readonly string[], after: readonly string[]): string[] {
  const baseline = new Set(before);
  return after.filter((name) => !baseline.has(name)).sort();
}

const CallRecordSchema = z.object({
  cwd: z.string(),
  configPath: z.string().nullable(),
  configExists: z.boolean(),
  rootEntries: z.array(z.string()),
});

describe('client package declaration host outside the project tree', () => {
  test('declaration emit writes no file in the project root, on success or refusal', async () => {
    const isolated = await createClientProject('extensionless');
    const outDir = await mkdtemp(join(tmpdir(), 'sk-client-out-'));
    const probeDir = await mkdtemp(join(tmpdir(), 'sk-client-probe-'));
    temporary.push(isolated, outDir, probeDir);

    const before = (await readdir(isolated)).sort();

    // Negative control: the snapshot comparator reports a temporary dotfile in the project root.
    const sentinel = join(isolated, '.client-package-probe.tsconfig.json');
    await writeFile(sentinel, '{}\n');
    expect(addedRootEntries(before, await readdir(isolated))).toEqual([
      '.client-package-probe.tsconfig.json',
    ]);
    await rm(sentinel, { force: true });
    expect(addedRootEntries(before, await readdir(isolated))).toEqual([]);

    const logFile = join(probeDir, 'tsc-calls.ndjson');
    const wrapper = join(probeDir, 'tsc-wrapper.sh');
    const recorder = join(probeDir, 'record.mjs');
    await writeFile(
      recorder,
      "import { appendFileSync, existsSync, readdirSync } from 'node:fs';\n" +
        'const [root, logPath, ...args] = process.argv.slice(2);\n' +
        "const flagIndex = args.indexOf('-p');\n" +
        'const configPath = flagIndex >= 0 ? args[flagIndex + 1] : undefined;\n' +
        'appendFileSync(logPath, JSON.stringify({\n' +
        '  cwd: process.cwd(),\n' +
        '  configPath: configPath ?? null,\n' +
        '  configExists: configPath ? existsSync(configPath) : false,\n' +
        '  rootEntries: readdirSync(root).sort(),\n' +
        "}) + '\\n');\n",
    );
    const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
    await writeFile(
      wrapper,
      `#!/bin/sh\n${shellQuote(process.execPath)} ${shellQuote(recorder)} ${shellQuote(isolated)} ${shellQuote(logFile)} "$@"\nexec ${shellQuote(process.execPath)} ${shellQuote(TSC)} "$@"\n`,
    );
    await chmod(wrapper, 0o755);

    const readEmitCalls = async () =>
      (await readFile(logFile, 'utf8'))
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => CallRecordSchema.parse(JSON.parse(line)))
        .filter((record) => record.cwd === isolated);

    const built = await buildClientPackage({
      ...clientPackageOptions(isolated),
      outDir,
      executables: { tsc: wrapper },
    });
    expect(existsSync(built.tarball)).toBe(true);
    const successCalls = await readEmitCalls();
    expect(successCalls.length).toBe(1);
    const firstCall = successCalls[0];
    expect(firstCall?.configExists).toBe(true);
    expect(firstCall?.configPath).not.toBeNull();
    expect(relative(isolated, firstCall?.configPath ?? '').startsWith('..')).toBe(true);
    expect(addedRootEntries(before, firstCall?.rootEntries ?? [])).toEqual([]);
    expect(addedRootEntries(before, await readdir(isolated))).toEqual([]);

    await writeFiles(isolated, {
      'src/client/broken.ts': "export const limit: number = 'ten';\n",
    });
    const beforeRefusal = (await readdir(isolated)).sort();
    const refusal = await buildClientPackage({
      ...clientPackageOptions(isolated),
      entries: { '.': join(isolated, 'src/client/broken.ts') },
      outDir,
      executables: { tsc: wrapper },
    }).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(ClientPackageError);
    if (refusal instanceof ClientPackageError)
      expect(refusal.reason).toBe('declarations');
    const afterRefusalCalls = await readEmitCalls();
    expect(afterRefusalCalls.length).toBe(2);
    const refusalCall = afterRefusalCalls[1];
    expect(refusalCall?.configExists).toBe(true);
    expect(relative(isolated, refusalCall?.configPath ?? '').startsWith('..')).toBe(true);
    expect(addedRootEntries(beforeRefusal, refusalCall?.rootEntries ?? [])).toEqual([]);
    expect(addedRootEntries(beforeRefusal, await readdir(isolated))).toEqual([]);
  }, 120_000);

  test('declaration emit resolves monorepo types, explicit typeRoots, zero node_modules and composite tsconfigs', async () => {
    const outer = await mkdtemp(join(tmpdir(), 'sk-client-mono-'));
    const outDir = await mkdtemp(join(tmpdir(), 'sk-client-mono-out-'));
    temporary.push(outer, outDir);

    // A regular file named `node_modules` above the workspace must be ignored cleanly.
    await writeFile(join(outer, 'node_modules'), 'not-a-directory\n');
    const mono = join(outer, 'mono');
    const app = join(mono, 'packages/app');
    const realAppModules = join(outer, 'real-app-node-modules');
    await writeFiles(outer, {
      'mono/node_modules/@types/mono-only/index.d.ts':
        'declare const MONO_GLOBAL: string;\n',
      'mono/node_modules/@types/shadowed/index.d.ts':
        'declare const SHADOWED_GLOBAL: number;\n',
      'mono/node_modules/plain-types/package.json': JSON.stringify({
        name: 'plain-types',
        version: '1.0.0',
        types: 'index.d.ts',
        exports: { '.': { types: './index.d.ts' }, './sub': { types: './sub.d.ts' } },
      }),
      'mono/node_modules/plain-types/index.d.ts':
        'declare const PLAIN_GLOBAL: boolean;\n',
      'mono/node_modules/plain-types/sub.d.ts': 'declare const PLAIN_SUB: boolean;\n',
      'real-app-node-modules/@types/shadowed/index.d.ts':
        'declare const SHADOWED_GLOBAL: string;\n',
      'real-app-node-modules/sentinel.txt': 'untouched\n',
      'mono/packages/app/custom-types/custom-bar/index.d.ts':
        'declare const CUSTOM_BAR: number;\n',
      'mono/packages/app/tsconfig.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'Preserve',
          moduleResolution: 'bundler',
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          types: ['mono-only', 'shadowed', 'plain-types', 'plain-types/sub'],
        },
        include: ['src'],
      }),
      'mono/packages/app/tsconfig.custom.json': JSON.stringify({
        extends: './tsconfig.json',
        compilerOptions: { typeRoots: ['./custom-types'], types: ['custom-bar'] },
      }),
      'mono/packages/app/tsconfig.composite.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'Preserve',
          moduleResolution: 'bundler',
          strict: true,
          composite: true,
          incremental: true,
          tsBuildInfoFile: './.tsbuildinfo',
          rootDirs: ['./src'],
          paths: { '@internal/*': ['./src/*'] },
          types: [],
        },
        references: [],
      }),
      'mono/packages/app/src/internal-helper.ts': 'export const FACTOR = 7;\n',
      'mono/packages/app/src/index.ts':
        'export function summary(): [string, string, boolean, boolean] {\n' +
        '  return [MONO_GLOBAL, SHADOWED_GLOBAL, PLAIN_GLOBAL, PLAIN_SUB];\n' +
        '}\n',
      'mono/packages/app/src/custom.ts':
        'export const customValue = (): number => CUSTOM_BAR;\n',
      'mono/packages/app/src/composite.ts':
        "import { FACTOR } from '@internal/internal-helper';\n" +
        'export const scaled = (value: number): number => value * FACTOR;\n',
    });
    await symlink(dirname(dirname(TSC)), join(mono, 'node_modules/typescript'));
    // A dangling `node_modules` symlink on an ancestor must be ignored cleanly.
    await symlink(
      join(outer, 'missing-node-modules'),
      join(mono, 'packages/node_modules'),
    );
    await symlink(realAppModules, join(app, 'node_modules'));

    const appBefore = (await readdir(app)).sort();
    const monoBuilt = await buildClientPackage({
      name: '@example/mono-client',
      version: '1.0.0',
      entries: { '.': join(app, 'src/index.ts') },
      tsconfig: join(app, 'tsconfig.json'),
      outDir,
      proof: { exports: { '.': ['summary'] } },
    });
    expect(monoBuilt.exports['.']).toEqual(['summary']);
    expect(await readFile(join(realAppModules, 'sentinel.txt'), 'utf8')).toBe(
      'untouched\n',
    );
    expect((await readdir(app)).sort()).toEqual(appBefore);

    const customBuilt = await buildClientPackage({
      name: '@example/custom-client',
      version: '1.0.0',
      entries: { '.': join(app, 'src/custom.ts') },
      tsconfig: join(app, 'tsconfig.custom.json'),
      outDir,
      proof: { exports: { '.': ['customValue'] } },
    });
    expect(customBuilt.exports['.']).toEqual(['customValue']);

    const compositeBuilt = await buildClientPackage({
      name: '@example/composite-client',
      version: '1.0.0',
      entries: { '.': join(app, 'src/composite.ts') },
      tsconfig: join(app, 'tsconfig.composite.json'),
      outDir,
      proof: { exports: { '.': ['scaled'] } },
    });
    expect(compositeBuilt.exports['.']).toEqual(['scaled']);
    expect(existsSync(join(app, '.tsbuildinfo'))).toBe(false);
    expect(compositeBuilt.files.some((file) => file.path.includes('tsbuildinfo'))).toBe(
      false,
    );
    expect((await readdir(app)).sort()).toEqual(appBefore);

    // Zero ancestor `node_modules` (`k === 0`): declaration host works directly without symlinks.
    const bare = await mkdtemp(join(tmpdir(), 'sk-client-bare-'));
    temporary.push(bare);
    await writeFiles(bare, {
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'Preserve',
          moduleResolution: 'bundler',
          strict: true,
          noEmit: true,
          types: [],
        },
        include: ['src'],
      }),
      'src/index.ts': 'export const identity = <T>(value: T): T => value;\n',
    });
    const bareBefore = (await readdir(bare)).sort();
    const bareBuilt = await buildClientPackage({
      name: '@example/bare-client',
      version: '1.0.0',
      entries: { '.': join(bare, 'src/index.ts') },
      tsconfig: join(bare, 'tsconfig.json'),
      outDir,
      executables: { tsc: TSC },
      proof: { exports: { '.': ['identity'] } },
    });
    expect(bareBuilt.exports['.']).toEqual(['identity']);
    expect((await readdir(bare)).sort()).toEqual(bareBefore);

    // Duplicate realpath deduplication preserves nearest-wins priority across an intervening layer.
    const dedup = await mkdtemp(join(tmpdir(), 'sk-client-dedup-'));
    temporary.push(dedup);
    const sharedX = join(dedup, 'shared-x');
    const middleY = join(dedup, 'middle-y');
    const leaf = join(dedup, 'workspace/mid/leaf');
    await writeFiles(dedup, {
      'shared-x/@types/prio/index.d.ts': 'declare const PRIO_VAL: string;\n',
      'middle-y/@types/prio/index.d.ts': 'declare const PRIO_VAL: number;\n',
      'workspace/mid/leaf/tsconfig.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'Preserve',
          moduleResolution: 'bundler',
          strict: true,
          noEmit: true,
          types: ['prio'],
        },
        include: ['src'],
      }),
      'workspace/mid/leaf/src/index.ts':
        'export const prioLabel = (): string => PRIO_VAL;\n',
    });
    await symlink(sharedX, join(dedup, 'workspace/node_modules'));
    await symlink(middleY, join(dedup, 'workspace/mid/node_modules'));
    await symlink(sharedX, join(leaf, 'node_modules'));
    const dedupBuilt = await buildClientPackage({
      name: '@example/dedup-client',
      version: '1.0.0',
      entries: { '.': join(leaf, 'src/index.ts') },
      tsconfig: join(leaf, 'tsconfig.json'),
      outDir,
      executables: { tsc: TSC },
      proof: { exports: { '.': ['prioLabel'] } },
    });
    expect(dedupBuilt.exports['.']).toEqual(['prioLabel']);
  }, 120_000);
});
