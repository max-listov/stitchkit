/**
 * Guard: what a layer of the starter declares cannot fall behind its own variables.
 *
 * Kept by hand the list drifts the moment a variable changes, and the only thing that noticed
 * was the packed lane, minutes into a run.
 */

import { expect, test } from 'bun:test';
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { worktreeInputGeneration } from './gate-input-generation';
import {
  declarationPath,
  LAYERS,
  renderLayerDeclaration,
} from './sync-starter-declarations';

/** A variable that only this layer reads. */
const OWN_VARIABLE = {
  'databases/sqlite': 'DATABASE_PATH',
  'databases/postgres': 'DATABASE_URL',
  'examples/repository': 'GITHUB_REPOSITORY',
  'parts/owner': 'OWNER_PASSWORD_HASH',
  'parts/inquiries': 'NOTIFY_URL',
};

test('every layer with variables of its own is covered', () => {
  expect(LAYERS.toSorted()).toEqual(Object.keys(OWN_VARIABLE).toSorted());
});

for (const [layer, variable] of Object.entries(OWN_VARIABLE)) {
  test(`${layer} declares its own variables and none of the template's`, async () => {
    const written = await readFile(declarationPath(layer), 'utf8');
    expect(written).toBe(await renderLayerDeclaration(layer));
    expect(written).toContain(`"${variable}"`);
    expect(written).not.toContain('"BIND_HOST"');
  });
}

test('actual declaration CLI preserves no-op generation, repairs stale/missing files and exposes IO refusals', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'declaration-writer-cli-'));
  try {
    await mkdir(join(scratch, 'scripts'));
    await cp(
      join(import.meta.dir, 'sync-starter-declarations.ts'),
      join(scratch, 'scripts/sync-starter-declarations.ts'),
    );
    const scaffolder = join(scratch, 'packages/create-stitchkit');
    for (const path of [
      'src',
      'template/scripts',
      'examples/repository/packages/config/src',
    ])
      await mkdir(join(scaffolder, path), { recursive: true });
    await writeFile(
      join(scaffolder, 'src/options.ts'),
      "export const DatabaseSchema = { options: [] };\nexport const ExampleSchema = { options: ['repository'] };\nexport const PartSchema = { options: [] };\n",
    );
    await cp(
      join(import.meta.dir, '../packages/create-stitchkit/src/overlay.ts'),
      join(scaffolder, 'src/overlay.ts'),
    );
    await writeFile(
      join(scaffolder, 'template/scripts/declaration.ts'),
      'export function renderEnvVariables(input) { return Object.keys(input.shape).map((name) => ({ name })); }\n',
    );
    await mkdir(join(scaffolder, 'node_modules'));
    await symlink(
      join(import.meta.dir, '../packages/core'),
      join(scaffolder, 'node_modules/stitchkit'),
    );
    await symlink(
      join(import.meta.dir, '../packages/core/node_modules/zod'),
      join(scaffolder, 'node_modules/zod'),
    );
    await writeFile(
      join(scaffolder, 'examples/repository/packages/config/src/features.ts'),
      "import { z } from 'zod';\nexport const featureServerSchema = { FEATURE: z.string() };\n",
    );
    const init = Bun.spawn(['git', 'init', '--quiet'], { cwd: scratch });
    expect(await init.exited).toBe(0);
    const file = join(scaffolder, 'examples/repository/project.json.merge');
    async function run() {
      const child = Bun.spawn(
        [process.execPath, join(scratch, 'scripts/sync-starter-declarations.ts')],
        {
          cwd: scratch,
          stdout: 'pipe',
          stderr: 'pipe',
          timeout: 5000,
          killSignal: 'SIGKILL',
        },
      );
      const [out, err, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { code, output: out + err };
    }
    expect((await run()).code).toBe(0); // Missing declaration gets written.
    const expected = await readFile(file, 'utf8');
    expect(JSON.parse(expected).env.variables).toEqual([{ name: 'FEATURE' }]);
    const initial = await worktreeInputGeneration(scratch);
    const before = await stat(file, { bigint: true });
    expect(await run()).toEqual({ code: 0, output: '' });
    expect(await worktreeInputGeneration(scratch)).toBe(initial);
    expect((await stat(file, { bigint: true })).mtimeNs).toBe(before.mtimeNs);
    await writeFile(file, '{}\n');
    expect((await run()).code).toBe(0);
    expect(await readFile(file, 'utf8')).toBe(expected);
    await rm(file);
    await mkdir(file); // Deterministic IO refusal, also under root.
    const refused = await run();
    expect(refused.code).not.toBe(0);
    expect(refused.output).toMatch(/EISDIR|directory/);
    await rm(file, { recursive: true });
    await writeFile(
      join(scaffolder, 'examples/repository/packages/config/src/features.ts'),
      `import { rmSync } from 'node:fs';
export const featureServerSchema = {};
rmSync(${JSON.stringify(join(scaffolder, 'examples/repository'))}, { recursive: true });
`,
    );
    const writeRefused = await run();
    expect(writeRefused.code).not.toBe(0);
    expect(writeRefused.output).toMatch(/ENOENT/);
    expect(writeRefused.output).toContain('Declaration write refused');
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}, 15_000);

test('the build writes the declarations after the core they are read with', async () => {
  const { build } = (await Bun.file(join(import.meta.dir, '../package.json')).json())
    .scripts;
  const at = (step: string) => String(build).indexOf(`--step '${step}::`);
  expect(at('stitchkit build')).toBeGreaterThan(-1);
  expect(at('gen:starter-declarations')).toBeGreaterThan(at('stitchkit build'));
  expect(at('create-stitchkit build')).toBeGreaterThan(at('gen:starter-declarations'));
});
