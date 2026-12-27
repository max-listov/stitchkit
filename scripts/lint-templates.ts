/**
 * Every template under both lints a project of it can have: its own Biome rules, and the strict
 * ones of StitchDevKit after `create-stitchkit devkit add`. The application is created with each
 * database it can have, because a layer of a database is code only over the template.
 *
 * It runs in a copy: the check compares the identity a repository declares with its Git remote, and
 * inside this checkout a template declares one project and sits in the remote of another. The copy
 * holds what the scaffolder would copy and borrows the dependencies of the template; PostgreSQL
 * has more of them, so that one installs its own. They are installed first where they are missing, as in a CI job: one template links packages of this
 * repository by a relative path, so a copy cannot install them.
 */
import { existsSync } from 'node:fs';
import { cp, mkdir, readdir, rename, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { addDevKit } from '../packages/create-stitchkit/src/devkit';
import {
  DatabaseSchema,
  type Part,
  PartSchema,
} from '../packages/create-stitchkit/src/options';
import { addParts } from '../packages/create-stitchkit/src/parts';
import {
  isTemplateSourcePathIncluded,
  scaffoldProject,
} from '../packages/create-stitchkit/src/scaffold';
import { createOwnedTempDir } from './test-temp-residue';

const generator = resolve(import.meta.dir, '../packages/create-stitchkit');
const TEMPLATES = [
  'templates/agent',
  'templates/telegram-bot',
  'templates/local-service',
  'templates/site',
];

async function run(command: string[], cwd: string): Promise<number> {
  return Bun.spawn(command, { cwd, stdout: 'inherit', stderr: 'inherit' }).exited;
}

async function install(project: string): Promise<void> {
  const command = ['bun', 'install', '--frozen-lockfile', '--ignore-scripts'];
  if ((await run(command, project)) !== 0)
    throw new Error(`[lint-templates] the dependencies of ${project} are not installed`);
}

/** The dependencies of the template, and the StitchDevKit of this repository beside them. */
async function borrowDependencies(source: string, copy: string): Promise<void> {
  const from = join(source, 'node_modules');
  const to = join(copy, 'node_modules');
  await mkdir(join(to, '.bin'), { recursive: true });
  for (const entry of await readdir(from)) {
    if (entry === '.bin' || entry === 'stitchdevkit') continue;
    await symlink(join(from, entry), join(to, entry));
  }
  for (const entry of await readdir(join(from, '.bin'))) {
    if (entry === 'devkit') continue;
    await symlink(join(from, '.bin', entry), join(to, '.bin', entry));
  }
  await linkDevKit(copy);
}

async function linkDevKit(copy: string): Promise<void> {
  const own = resolve(generator, '../../node_modules');
  const to = join(copy, 'node_modules');
  await symlink(join(own, 'stitchdevkit'), join(to, 'stitchdevkit'));
  await symlink(join(own, '.bin/devkit'), join(to, '.bin/devkit'));
}

/** The strict rules judge an unused export by the files Git lists. */
async function commitToIndex(copy: string): Promise<void> {
  if (!existsSync(join(copy, '.git'))) await run(['git', 'init', '--quiet'], copy);
  await run(['git', 'add', '--all'], copy);
}

async function copyTemplate(template: string, copy: string): Promise<void> {
  const source = join(generator, template);
  await cp(source, copy, {
    recursive: true,
    filter: (path) => isTemplateSourcePathIncluded(relative(source, path)),
  });
  await rename(join(copy, '_gitignore'), join(copy, '.gitignore'));
  if (!existsSync(join(source, 'node_modules'))) await install(source);
  await borrowDependencies(source, copy);
}

/** The form brings dependencies of its own, so this one installs them. */
async function createSiteWithForm(copy: string): Promise<void> {
  await scaffoldProject(join(generator, 'templates/site'), copy, {
    identityModule: false,
  });
  await addParts(copy, ['inquiries']);
  if ((await run(['bun', 'install', '--ignore-scripts'], copy)) !== 0)
    throw new Error('[lint-templates] the dependencies of the form are not installed');
  await linkDevKit(copy);
}

async function createApplication(
  database: string,
  copy: string,
  parts: readonly Part[] = [],
): Promise<void> {
  const layer = join(generator, 'databases', database);
  await scaffoldProject(join(generator, 'template'), copy, {
    overlays: existsSync(layer) ? [layer] : [],
  });
  if (parts.length > 0) await addParts(copy, parts);
  if (existsSync(join(layer, 'bun.lock'))) {
    await install(copy);
    await linkDevKit(copy);
    if ((await run(['bun', 'run', 'generate'], copy)) !== 0)
      throw new Error(`[lint-templates] ${database}: the generated code was not written`);
    return;
  }
  const template = join(generator, 'template');
  if (!existsSync(join(template, 'node_modules'))) await install(template);
  await borrowDependencies(template, copy);
}

const parent = createOwnedTempDir('stitchkit-template-lint-', tmpdir());
const failed: string[] = [];
/** One project by its name, for whoever repairs it. */
const only = Bun.argv[2];
const projects = [
  ...TEMPLATES.map((template) => ({
    name: template,
    make: (copy: string) => copyTemplate(template, copy),
  })),
  { name: 'site-with-form', make: createSiteWithForm },
  {
    name: 'application-with-parts',
    make: (copy: string) => createApplication('sqlite', copy, PartSchema.options),
  },
  ...DatabaseSchema.options.map((database) => ({
    name: `application-${database}`,
    make: (copy: string) => createApplication(database, copy),
  })),
];
try {
  for (const { name, make } of projects.filter(({ name }) => !only || name === only)) {
    const copy = join(parent, name.replace('/', '-'));
    await make(copy);
    await commitToIndex(copy);
    console.log(`[lint-templates] ${name}`);
    if ((await run(['bun', 'run', 'lint'], copy)) !== 0) failed.push(name);
    await addDevKit(copy, { install: false });
    await commitToIndex(copy);
    if ((await run(['bun', 'run', 'lint'], copy)) !== 0) {
      failed.push(`${name} with StitchDevKit`);
    }
  }
} finally {
  await rm(parent, { recursive: true, force: true });
}
if (failed.length > 0) {
  console.error(`[lint-templates] refused: ${failed.join(', ')}`);
  process.exit(1);
}
