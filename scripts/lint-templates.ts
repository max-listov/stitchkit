/**
 * Every template under the `lint` its generated project runs, `devkit quality check`.
 *
 * It runs in a copy: the check compares the identity a repository declares with its Git remote, and
 * inside this checkout a template declares one project and sits in the remote of another. The copy
 * holds what the scaffolder would copy and borrows the dependencies of the template. They are
 * installed there first where they are missing, as in a CI job: one template links packages of this
 * repository by a relative path, so a copy cannot install them.
 */
import { existsSync } from 'node:fs';
import { cp, mkdtemp, rename, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { isTemplateSourcePathIncluded } from '../packages/create-stitchkit/src/scaffold';

const generator = resolve(import.meta.dir, '../packages/create-stitchkit');
const TEMPLATES = [
  'template',
  'templates/agent',
  'templates/telegram-bot',
  'templates/local-service',
];

async function run(command: string[], cwd: string): Promise<number> {
  return Bun.spawn(command, { cwd, stdout: 'inherit', stderr: 'inherit' }).exited;
}

async function install(project: string): Promise<void> {
  const command = ['bun', 'install', '--frozen-lockfile', '--ignore-scripts'];
  if ((await run(command, project)) !== 0)
    throw new Error(`[lint-templates] the dependencies of ${project} are not installed`);
}

const parent = await mkdtemp(join(tmpdir(), 'stitchkit-template-lint-'));
const failed: string[] = [];
try {
  for (const template of TEMPLATES) {
    const source = join(generator, template);
    const copy = join(parent, template.replace('/', '-'));
    await cp(source, copy, {
      recursive: true,
      filter: (path) => isTemplateSourcePathIncluded(relative(source, path)),
    });
    await rename(join(copy, '_gitignore'), join(copy, '.gitignore'));
    if (!existsSync(join(source, 'node_modules'))) await install(source);
    await symlink(join(source, 'node_modules'), join(copy, 'node_modules'));
    // An unused export is judged by the files Git lists.
    await run(['git', 'init', '--quiet'], copy);
    await run(['git', 'add', '--all'], copy);
    console.log(`[lint-templates] ${template}`);
    if ((await run(['bun', 'run', 'lint'], copy)) !== 0) failed.push(template);
  }
} finally {
  await rm(parent, { recursive: true, force: true });
}
if (failed.length > 0) {
  console.error(`[lint-templates] refused: ${failed.join(', ')}`);
  process.exit(1);
}
