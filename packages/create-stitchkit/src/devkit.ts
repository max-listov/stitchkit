import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import type { Template } from './options';

/**
 * StitchDevKit in a created project: added when somebody wants it, and gone
 * without a trace when they do not.
 *
 * A project runs, builds and checks itself without it. DevKit brings the strict
 * code rules, the development stand and the releases. Which rules those are and
 * how they stand in `biome.json` is DevKit's own knowledge, so its
 * `quality connect` writes them; what only this generator knows is what the
 * project consists of, and that is `devkit/<template>/` beside this file.
 */

/** The release every template was proven with. */
export const DEVKIT_VERSION = '0.334.0';

const PACKAGE = resolve(import.meta.dir, '..');
const RECIPES = join(PACKAGE, 'devkit');
const PASSPORT = '.passport.json';
const CONFIG = 'devkit.config.ts';
/** What DevKit writes for one machine; the rules beside them belong to the repository. */
const MACHINE_FILES = ['.devkit/gates.json', '.devkit/consumer-update.lock'];
const SETTINGS = [PASSPORT, 'biome.json', 'package.json'];
const STRICT_LINT = 'devkit quality check';
const OWN_LINT = 'biome check .';

/** What tells the templates apart in a project created long ago: a part of it or a dependency. */
const LANDMARKS: readonly {
  template: Template;
  /** A directory or a file. */
  directory?: string;
  dependency?: string;
}[] = [
  { template: 'application', directory: 'packages/frontend' },
  { template: 'local-service', directory: 'packages/core' },
  { template: 'site', directory: 'scripts/ready-pages.ts' },
  { template: 'agent', dependency: 'stitchkit-tui' },
  { template: 'telegram-bot', dependency: 'grammy' },
];

const ManifestSchema = z.looseObject({
  name: z.string().min(1),
  scripts: z.record(z.string(), z.string()),
  dependencies: z.record(z.string(), z.string()).optional(),
  devDependencies: z.record(z.string(), z.string()).optional(),
});
const PassportSchema = z.looseObject({
  identity: z.object({ repositoryId: z.string(), project: z.string() }),
  rules: z.looseObject({ scan: z.looseObject({ roots: z.array(z.string()) }) }),
});
const BiomeSchema = z.looseObject({
  extends: z.array(z.string()).default([]),
  plugins: z.array(z.string()).default([]),
});

async function readJson<Value>(
  schema: z.ZodType<Value>,
  ...path: string[]
): Promise<Value> {
  return schema.parse(JSON.parse(await readFile(join(...path), 'utf8')));
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(value, undefined, 2)}\n`);
}

function command(project: string, [executable = '', ...args]: string[]): void {
  const { status, error } = spawnSync(executable, args, {
    cwd: project,
    stdio: 'inherit',
  });
  if (status !== 0) {
    throw new Error(`${[executable, ...args].join(' ')} failed in ${project}`, {
      cause: error,
    });
  }
}

/** Settings in the layout the project's own formatter gives them. */
function format(project: string, files: string[]): void {
  const present = files.filter((file) => existsSync(join(project, file)));
  command(project, [
    'bun',
    'x',
    '--no-install',
    'biome',
    'format',
    '--write',
    ...present,
  ]);
}

function templateOf(
  project: string,
  { dependencies }: z.infer<typeof ManifestSchema>,
): Template {
  const found = LANDMARKS.find(
    ({ directory, dependency }) =>
      (directory && existsSync(join(project, directory))) ||
      (dependency && dependencies?.[dependency]),
  );
  if (found) return found.template;
  throw new Error(
    `${project} is not a project of these templates. Add StitchDevKit to it with \`devkit consumer-update .\`.`,
  );
}

const PRESET_SECTIONS = ['markdown', 'formatter', 'javascript', 'assist', 'linter'];

function templateBiome(
  project: string,
  manifest: z.infer<typeof ManifestSchema>,
): string {
  const template = templateOf(project, manifest);
  const source = template === 'application' ? 'template' : `templates/${template}`;
  return join(PACKAGE, source, 'biome.json');
}

/**
 * `quality connect` drops from `biome.json` what its preset says too, so a project that leaves
 * the preset needs those sections again. A value the project set since then stays.
 */
function withOwnFormat(
  template: Record<string, unknown>,
  own: Record<string, unknown>,
): Record<string, unknown> {
  const restored = Object.entries(template).flatMap(([key, value]) => {
    if (PRESET_SECTIONS.includes(key)) return [[key, filled(value, own[key])]];
    return key in own ? [[key, own[key]]] : [];
  });
  return { ...Object.fromEntries(restored), ...without(own, PRESET_SECTIONS) };
}

function without(
  value: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));
}

const SectionSchema = z.record(z.string(), z.unknown());

/** `own`, with whatever it leaves out taken from `defaults`. */
function filled(defaults: unknown, own: unknown): unknown {
  if (own === undefined) return defaults;
  const [base, change] = [
    SectionSchema.safeParse(defaults),
    SectionSchema.safeParse(own),
  ];
  if (!base.success || !change.success) return own;
  return {
    ...change.data,
    ...Object.fromEntries(
      Object.entries(base.data).map(([key, value]) => [
        key,
        filled(value, change.data[key]),
      ]),
    ),
  };
}

async function setLint(project: string, lint: string): Promise<void> {
  const file = join(project, 'package.json');
  // As it stands on disk: the schema would put the keys it names first.
  const manifest = await readJson(SectionSchema, file);
  const { scripts } = ManifestSchema.parse(manifest);
  await writeJson(file, { ...manifest, scripts: { ...scripts, lint } });
}

async function editIgnored(
  project: string,
  edit: (lines: string[]) => string[],
): Promise<void> {
  const file = join(project, '.gitignore');
  const lines = (await readFile(file, 'utf8')).trimEnd().split('\n');
  await writeFile(file, `${edit(lines).join('\n')}\n`);
}

/** Of the directories the strict rules can read, those the project has: they refuse an absent one. */
function withPresentRoots(
  project: string,
  { rules, ...passport }: z.infer<typeof PassportSchema>,
  roots: readonly string[],
): z.infer<typeof PassportSchema> {
  const present = roots.filter((root) => existsSync(join(project, root)));
  return { ...passport, rules: { ...rules, scan: { ...rules.scan, roots: present } } };
}

/** After a part was added: the strict rules, where the project has them, read its code too. */
export async function readPartsUnderDevKit(project: string): Promise<void> {
  const file = join(project, PASSPORT);
  if (!existsSync(file)) return;
  const manifest = await readJson(ManifestSchema, project, 'package.json');
  const recipe = join(RECIPES, templateOf(project, manifest), 'passport.json');
  const known = (await readJson(PassportSchema, recipe)).rules.scan.roots;
  const passport = await readJson(PassportSchema, file);
  const roots = new Set([...passport.rules.scan.roots, ...known]);
  await writeJson(file, withPresentRoots(project, passport, [...roots]));
  format(project, [PASSPORT]);
}

export interface AddDevKitOptions {
  /** `false` when `stitchdevkit` already stands in `node_modules`. */
  install?: boolean;
}

/** Adds StitchDevKit to a project that has its dependencies installed. */
export async function addDevKit(
  project: string,
  { install = true }: AddDevKitOptions = {},
): Promise<void> {
  if (existsSync(join(project, PASSPORT))) {
    throw new Error(`${project} already has StitchDevKit: ${PASSPORT} is there.`);
  }
  const manifest = await readJson(ManifestSchema, project, 'package.json');
  const { name } = manifest;
  const template = templateOf(project, manifest);
  const passport = await readJson(PassportSchema, RECIPES, template, 'passport.json');
  await writeJson(join(project, PASSPORT), {
    ...withPresentRoots(project, passport, passport.rules.scan.roots),
    identity: { repositoryId: `example/${name}`, project: name },
  });
  const config = join(RECIPES, template, CONFIG);
  if (existsSync(config)) await copyFile(config, join(project, CONFIG));

  if (install) {
    command(project, [
      'bun',
      'add',
      '--dev',
      '--exact',
      `stitchdevkit@${DEVKIT_VERSION}`,
    ]);
  }
  command(project, [
    'bun',
    'x',
    '--no-install',
    'devkit',
    'quality',
    'connect',
    'strict',
  ]);
  await setLint(project, STRICT_LINT);
  await editIgnored(project, (lines) => [...lines, ...MACHINE_FILES]);
  format(project, SETTINGS);
}

/** Takes StitchDevKit out again; the project keeps its own Biome rules. */
export async function removeDevKit(project: string): Promise<void> {
  const manifest = await readJson(ManifestSchema, project, 'package.json');
  const { devDependencies } = manifest;
  if (!devDependencies?.stitchdevkit && !existsSync(join(project, PASSPORT))) {
    throw new Error(`${project} has no StitchDevKit.`);
  }
  const file = join(project, 'biome.json');
  const { extends: presets, plugins, ...own } = await readJson(BiomeSchema, file);
  const isOwn = (path: string) =>
    !path.includes('stitchdevkit/') && !path.startsWith('./.devkit/');
  const kept = { extends: presets.filter(isOwn), plugins: plugins.filter(isOwn) };
  await writeJson(file, {
    ...withOwnFormat(await readJson(BiomeSchema, templateBiome(project, manifest)), own),
    ...(kept.extends.length > 0 && { extends: kept.extends }),
    ...(kept.plugins.length > 0 && { plugins: kept.plugins }),
  });
  await setLint(project, OWN_LINT);
  await editIgnored(project, (lines) =>
    lines.filter((line) => !MACHINE_FILES.includes(line)),
  );
  await Promise.all(
    [PASSPORT, CONFIG, '.devkit'].map((entry) =>
      rm(join(project, entry), { recursive: true, force: true }),
    ),
  );
  if (devDependencies?.stitchdevkit) command(project, ['bun', 'remove', 'stitchdevkit']);
  format(project, SETTINGS);
}
