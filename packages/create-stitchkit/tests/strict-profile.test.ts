import { expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';

/**
 * A project is born on the strict profile of StitchDevKit, not asked to connect it later. The rules
 * themselves run in the lanes, over a generated project; this holds what makes them run at all.
 */
const generator = resolve(import.meta.dir, '..');
/** The DevKit of this repository: the templates are not installed in every job that tests them. */
const devkit = resolve(generator, '../../node_modules/stitchdevkit');
const TEMPLATES = [
  'template',
  'templates/agent',
  'templates/telegram-bot',
  'templates/local-service',
];

const read = <T>(schema: z.ZodType<T>, ...path: string[]) =>
  schema.parse(JSON.parse(readFileSync(join(generator, ...path), 'utf8')));

test.each(TEMPLATES)('%s pins the DevKit whose rules are compared here', (template) => {
  const { version } = z
    .object({ version: z.string() })
    .parse(JSON.parse(readFileSync(join(devkit, 'package.json'), 'utf8')));
  expect(readFileSync(join(generator, template, 'package.json'), 'utf8')).toContain(
    `"stitchdevkit": "${version}"`,
  );
});

test.each(TEMPLATES)(
  '%s declares the strict profile and lists every rule of it',
  (template) => {
    const passport = read(
      z.object({
        rules: z.looseObject({
          biomeProfile: z.string(),
          deferred: z.unknown().optional(),
        }),
      }),
      template,
      '.passport.json',
    );
    expect(passport.rules.biomeProfile).toBe('strict');
    expect(passport.rules.deferred).toBeUndefined();

    const biome = read(
      z.object({ extends: z.array(z.string()), plugins: z.array(z.string()) }),
      template,
      'biome.json',
    );
    expect(biome.extends).toContain('stitchdevkit/quality/biome');
    const shipped = readdirSync(join(devkit, 'quality/plugins')).filter((name) =>
      name.endsWith('.grit'),
    );
    expect(shipped.length).toBeGreaterThan(10);
    const listed = biome.plugins.map((path) => path.split('/').at(-1) ?? path);
    expect(listed.sort()).toEqual(shipped.sort());
    for (const path of [...biome.plugins, ...biome.extends])
      if (path.startsWith('./.devkit/'))
        expect(existsSync(join(generator, template, path)), path).toBe(true);

    const { scripts } = read(
      z.object({ scripts: z.looseObject({ lint: z.string() }) }),
      template,
      'package.json',
    );
    expect(scripts.lint).toBe('devkit quality check');
  },
);
