import { afterEach, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import {
  addDevKit,
  DEVKIT_VERSION,
  readPartsUnderDevKit,
  removeDevKit,
} from '../src/devkit';
import { addParts } from '../src/parts';
import { scaffoldProject } from '../src/scaffold';

/**
 * A project works without StitchDevKit, and one command adds it or takes it out. The rules
 * themselves run in `scripts/lint-templates.ts`, over every template.
 */
const generator = resolve(import.meta.dir, '..');
const installed = resolve(generator, '../../node_modules');
const TEMPLATES = {
  application: 'template',
  agent: 'templates/agent',
  'telegram-bot': 'templates/telegram-bot',
  'local-service': 'templates/local-service',
  site: 'templates/site',
};
const NAMES = Object.entries(TEMPLATES);

const created: string[] = [];
afterEach(async () => {
  await Promise.all(
    created.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

/** A new project with the two tools these commands run, and no network. */
async function project(source: string, overlays: string[] = []): Promise<string> {
  const parent = await mkdtemp(join(tmpdir(), 'stitchkit-devkit-'));
  created.push(parent);
  const destination = join(parent, 'talk-control');
  const own = source === 'template';
  await scaffoldProject(join(generator, source), destination, {
    identityModule: own,
    lockfile: own,
    stitchkitCatalogTarget: '1.0.0',
    overlays,
  });
  const modules = join(destination, 'node_modules');
  await mkdir(join(modules, '.bin'), { recursive: true });
  for (const entry of ['@biomejs', 'stitchdevkit', 'zod', '.bin/biome', '.bin/devkit']) {
    await symlink(join(installed, entry), join(modules, entry));
  }
  await symlink(resolve(generator, '../core'), join(modules, 'stitchkit'));
  return destination;
}

const SETTINGS = ['biome.json', 'package.json', '.gitignore'];
const settings = (destination: string) =>
  Object.fromEntries(
    SETTINGS.map((file) => [file, readFileSync(join(destination, file), 'utf8')]),
  );

test('the DevKit this generator adds is the one its templates are checked with', async () => {
  const { version } = z
    .object({ version: z.string() })
    .parse(
      JSON.parse(await readFile(join(installed, 'stitchdevkit/package.json'), 'utf8')),
    );
  expect(DEVKIT_VERSION).toBe(version);
});

test.each(NAMES)('a new %s project names StitchDevKit nowhere', async (_, source) => {
  const destination = await project(source);
  const naming = readdirSync(destination, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.parentPath.includes('node_modules'))
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((file) => /\.(json|ts|tsx|mjs|toml|lock)$/.test(file))
    .filter((file) => /(?<![.\w-])(stitch)?devkit\b/.test(readFileSync(file, 'utf8')));
  expect(naming).toEqual([]);
});

test.each(NAMES)('%s takes the strict rules and gives them back', async (_, source) => {
  const destination = await project(source);
  const before = settings(destination);

  await addDevKit(destination, { install: false });

  const biome = z
    .object({ extends: z.array(z.string()), plugins: z.array(z.string()) })
    .parse(JSON.parse(settings(destination)['biome.json'] ?? ''));
  expect(biome.extends).toContain('stitchdevkit/quality/biome');
  const shipped = readdirSync(join(installed, 'stitchdevkit/quality/plugins')).filter(
    (name) => name.endsWith('.grit'),
  );
  expect(shipped.length).toBeGreaterThan(10);
  expect(biome.plugins.map((path) => path.split('/').at(-1) ?? path).sort()).toEqual(
    shipped.sort(),
  );
  expect(settings(destination)['package.json']).toContain(
    '"lint": "devkit quality check"',
  );
  expect(
    JSON.parse(await readFile(join(destination, '.passport.json'), 'utf8')),
  ).toMatchObject({
    identity: { repositoryId: 'example/talk-control', project: 'talk-control' },
    rules: { biomeProfile: 'strict' },
  });
  await expect(addDevKit(destination, { install: false })).rejects.toThrow('already has');

  await removeDevKit(destination);

  expect(settings(destination)).toEqual(before);
  for (const file of ['.passport.json', '.devkit', 'devkit.config.ts']) {
    expect(existsSync(join(destination, file)), file).toBe(false);
  }
  await expect(removeDevKit(destination)).rejects.toThrow('has no StitchDevKit');
});

test("removing StitchDevKit keeps the project's own Biome presets and plugins", async () => {
  const destination = await project('template');
  await addDevKit(destination, { install: false });
  const file = join(destination, 'biome.json');
  const biome = z
    .looseObject({ extends: z.array(z.string()), plugins: z.array(z.string()) })
    .parse(JSON.parse(await readFile(file, 'utf8')));
  await writeFile(join(destination, 'own.json'), '{}\n');
  await writeFile(join(destination, 'own.grit'), '`debugger`');
  await writeFile(
    file,
    JSON.stringify({
      ...biome,
      extends: [...biome.extends, './own.json'],
      plugins: [...biome.plugins, './own.grit'],
    }),
  );

  await removeDevKit(destination);

  expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({
    extends: ['./own.json'],
    plugins: ['./own.grit'],
  });
});

test('the strict rules read the server that a form brings to a site, whichever comes first', async () => {
  const rootsOf = async (destination: string): Promise<unknown> =>
    JSON.parse(await readFile(join(destination, '.passport.json'), 'utf8')).rules.scan
      .roots;
  const later = await project('templates/site');
  await readPartsUnderDevKit(later);
  expect(existsSync(join(later, '.passport.json'))).toBe(false);
  await addDevKit(later, { install: false });
  expect(await rootsOf(later)).toEqual(['src', 'scripts', 'tests']);
  await addParts(later, ['inquiries']);
  await readPartsUnderDevKit(later);
  expect(await rootsOf(later)).toEqual(['src', 'scripts', 'tests', 'server']);

  const before = await project('templates/site');
  await addParts(before, ['inquiries']);
  await addDevKit(before, { install: false });
  expect(await rootsOf(before)).toEqual(['src', 'server', 'scripts', 'tests']);
});

test('a directory of another make is refused by name', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'stitchkit-devkit-'));
  created.push(parent);
  await writeFile(join(parent, 'package.json'), '{"name":"other","scripts":{}}');
  await expect(addDevKit(parent, { install: false })).rejects.toThrow(
    'not a project of these templates',
  );
});

test.each([
  ['postgres', 'prisma'],
  ['sqlite', 'sqlite'],
  ['none', undefined],
] as const)(
  'application devkit.config.ts declares %s migration as %s',
  async (database, expectedKind) => {
    const layer = join(generator, 'databases', database);
    const destination = await project('template', existsSync(layer) ? [layer] : []);
    await addDevKit(destination, { install: false });
    const loaded = Bun.spawnSync(
      [
        process.execPath,
        '-e',
        'import config from "./devkit.config.ts"; console.log(JSON.stringify(config));',
      ],
      { cwd: destination, stdout: 'pipe', stderr: 'pipe' },
    );
    expect(loaded.exitCode, loaded.stderr.toString()).toBe(0);
    const parsed = z
      .looseObject({
        migrate: z.looseObject({ kind: z.string() }).optional(),
      })
      .parse(JSON.parse(loaded.stdout.toString()));
    expect(parsed.migrate?.kind).toBe(expectedKind);
  },
);
