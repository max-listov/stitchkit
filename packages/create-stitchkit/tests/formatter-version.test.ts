import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/**
 * The generator formats a project with its own Biome, and the project then
 * checks itself with the Biome it installs. Two versions can format the same
 * text differently, so every template locks, declares and describes the
 * version the generator resolves.
 */
const generator = resolve(import.meta.dir, '..');
const repository = resolve(generator, '../..');
const templates = [
  'template',
  'templates/agent',
  'templates/telegram-bot',
  'templates/local-service',
  'templates/site',
];

function lockedBiome(lockfile: string): string | undefined {
  return /"@biomejs\/biome": \["@biomejs\/biome@([^"]+)"/.exec(
    readFileSync(lockfile, 'utf8'),
  )?.[1];
}

const formatterVersion = lockedBiome(join(repository, 'bun.lock'));

test('the generator resolves one Biome version', () => {
  expect(formatterVersion).toMatch(/^\d+\.\d+\.\d+$/);
  const manifest = JSON.parse(readFileSync(join(generator, 'package.json'), 'utf8'));
  expect(manifest.dependencies['@biomejs/biome']).toBe(formatterVersion);
});

for (const template of templates) {
  test(`${template} checks itself with the generator's Biome`, () => {
    const directory = join(generator, template);
    const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
    const config = JSON.parse(readFileSync(join(directory, 'biome.json'), 'utf8'));
    expect(manifest.devDependencies['@biomejs/biome']).toBe(formatterVersion);
    expect(lockedBiome(join(directory, 'bun.lock'))).toBe(formatterVersion);
    expect(config.$schema).toBe(
      `https://biomejs.dev/schemas/${formatterVersion}/schema.json`,
    );
  });
}

test.each(templates)('%s is formatted as StitchDevKit formats', (template) => {
  // Otherwise adding it would rewrite every file of a project.
  const read = (...path: string[]) =>
    JSON.parse(readFileSync(join(repository, ...path), 'utf8'));
  const preset = read('node_modules/stitchdevkit/quality/configs/biome.json');
  const own = read('packages/create-stitchkit', template, 'biome.json');
  expect(own.formatter).toEqual(preset.formatter);
  // A template may name more globals than the preset, and nothing else may differ.
  const { globals, ...javascript } = own.javascript;
  const { globals: known, ...expected } = preset.javascript;
  expect(javascript).toEqual(expected);
  expect(globals).toEqual(expect.arrayContaining(known));
});
