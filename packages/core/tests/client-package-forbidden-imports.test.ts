import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  buildClientPackage,
  ForbiddenModuleError,
} from '../src/entrypoints/files/packaging';
import {
  clientPackageOptions,
  createClientProject,
  installConsumer,
  writeFiles,
  ZOD,
} from './support/client-package-fixture';
import { reapAfterEachTest } from './support/process-reaper';

reapAfterEachTest();

let project: string;
beforeEach(async () => {
  project = await createClientProject('extensionless');
});
afterEach(async () => {
  await rm(project, { recursive: true, force: true });
});

const rule = 'zod/v4';

for (const [kind, source] of [
  ['type import', "import type { ZodType } from 'zod/v4'; export type Label = ZodType;"],
  ['type re-export', "export type { ZodType as Label } from 'zod/v4';"],
  ['import type expression', "export type Label = import('zod/v4').ZodType;"],
] as const) {
  test(`forbiddenModules reaches a transitive ${kind} in declarations alone`, async () => {
    const base = clientPackageOptions(project);
    await writeFiles(project, {
      'src/index.ts': "export const ok=true; export type { Label } from './shape';",
      'src/shape.ts': source,
    });
    const options = { ...base, entries: { '.': join(project, 'src/index.ts') } };
    const built = await buildClientPackage(options);
    const consumer = await installConsumer({ [base.name]: built.tarball, zod: ZOD });
    try {
      const file = join(consumer, 'node_modules', base.name, 'dist/src/shape.d.ts');
      expect(await readFile(file, 'utf8')).toContain(rule);
    } finally {
      await rm(consumer, { recursive: true, force: true });
    }
    const error = await buildClientPackage({
      ...options,
      forbiddenModules: [rule],
    }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ForbiddenModuleError);
    expect(error).toMatchObject({
      module: rule,
      importedBy: 'dist/src/shape.d.ts',
      rule,
    });
    expect(existsSync(built.tarball)).toBe(false);
  }, 60_000);
}

test('a sibling subpath and text in comments or literal types do not match a declaration rule', async () => {
  await writeFiles(project, {
    'src/index.ts': `/** import('zod/v4').ZodType */
export type Label = "import('zod/v4').ZodType";
export type { ZodMiniString } from 'zod/v4-mini';
export const ok = true;`,
  });
  const result = await buildClientPackage({
    ...clientPackageOptions(project),
    entries: { '.': join(project, 'src/index.ts') },
    forbiddenModules: [rule, /zod/, 'src/terminal/'],
  });
  expect(result.exports['.']).toEqual(['ok']);
}, 60_000);

test('additional declarations refuse children of a forbidden subpath and platform imports', async () => {
  for (const [file, source, specifier, forbidden] of [
    [
      'api.d.mts',
      String.raw`export type Label = import('zod/\u00764/core').$ZodType;`,
      'zod/v4/core',
      rule,
    ],
    ['api.d.cts', "import type { Stats } from 'node:fs';", 'node:fs', 'node:fs'],
    ['api.d.ts', '/// <reference preserve="true" types="node" />', 'node', 'node'],
  ] as const) {
    await writeFiles(project, { [file]: source });
    const error = await buildClientPackage({
      ...clientPackageOptions(project),
      files: { [file]: join(project, file) },
      forbiddenModules: [forbidden],
    }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ForbiddenModuleError);
    expect(error).toMatchObject({ module: specifier, importedBy: file, rule: forbidden });
  }
}, 60_000);
