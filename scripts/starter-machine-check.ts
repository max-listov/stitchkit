/**
 * A new project on this machine, from archives and nothing of this checkout: each database is
 * created, checked, tested, built and started, those that keep data get the ready parts, a site is
 * built into files and gets its form, and one project starts under StitchDevKit.
 *
 *   bun starter-machine-check.ts <create-stitchkit.tgz> [<stitchdevkit.tgz> <stitchkit.tgz>]
 *
 * `STARTER_DATABASE_URL` names an empty PostgreSQL database. Without it the project with PostgreSQL
 * is checked and built, and has to refuse the start in one sentence.
 *
 * `bun build --target bun` makes one file of it, so it runs on a machine that has only Bun.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildStarter } from './starter-build';
import { provePartsAdded } from './starter-parts';
import { proveSite } from './starter-site';
import { proveDevKitStand, proveStandAlone } from './starter-stand';

const [create, devkit, stitchkit] = Bun.argv.slice(2).map((path) => resolve(path));
if (!create) throw new Error('Name the archive of create-stitchkit');
const server = Bun.env.STARTER_DATABASE_URL;

type Environment = Record<string, string | undefined>;

async function attempt(command: string[], cwd: string, env: Environment = Bun.env) {
  const child = Bun.spawn(command, { cwd, env, stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exitCode, output: `${stdout}\n${stderr}` };
}

async function run(command: string[], cwd: string, env?: Environment): Promise<void> {
  const { exitCode, output } = await attempt(command, cwd, env);
  if (exitCode !== 0)
    throw new Error(`${command.join(' ')} ended with ${exitCode}\n${output}`);
}

const root = await mkdtemp(join(tmpdir(), 'starter-machine-'));
const generator = join(root, 'node_modules/.bin/create-stitchkit');
const steps = 5 + (devkit ? 1 : 0) + (stitchkit ? (server ? 2 : 1) : 0);
let done = 0;
const report = (what: string, since: number) =>
  console.log(
    `ready ${++done}/${steps} ${what}, ${Math.round((performance.now() - since) / 1000)} s`,
  );

async function proveDatabase(database: 'none' | 'sqlite' | 'postgres'): Promise<void> {
  const since = performance.now();
  // A name of this run: a stand of another one may be on the same machine.
  const project = join(root, `sk-${database}-${process.pid}`);
  await run([generator, project, '--database', database], root);
  const env = {
    ...Bun.env,
    ...(database === 'postgres' && {
      DATABASE_URL: server ?? 'postgresql://nobody@127.0.0.1:1/absent',
    }),
  };
  await run(['bun', 'run', 'check'], project, env);
  await run(['bun', 'run', 'lint'], project, env);
  await run(['bun', 'run', 'test'], project, env);
  const built = await buildStarter(() => attempt(['bun', 'run', 'build'], project, env), {
    caches: [join(project, 'packages/frontend/.next')],
  });
  if (built.exitCode !== 0) throw new Error(`The build failed\n${built.output}`);
  if (database === 'postgres' && !server) {
    const { exitCode, output } = await attempt(['bun', 'run', 'dev'], project, env);
    if (exitCode === 0 || !output.includes('PostgreSQL does not answer at 127.0.0.1:1'))
      throw new Error(`dev did not say that PostgreSQL is not there\n${output}`);
    report('postgres is built and refuses to start without its server', since);
    return;
  }
  if (database === 'postgres') await run(['bun', 'run', 'db:setup'], project, env);
  await proveStandAlone({ generated: project, env });
  report(`${database} is built, runs and stops`, since);
  if (database === 'none' || !stitchkit) return;
  const added = performance.now();
  await takeArchives(project, { stitchkit });
  await provePartsAdded({ generated: project, generator, env });
  report(`the owner and the inquiries work on ${database}`, added);
}

/** The archives in place of the published versions, for StitchKit in every package that names it. */
async function takeArchives(project: string, archives: Record<string, string>) {
  const path = join(project, 'package.json');
  const manifest = JSON.parse(await readFile(path, 'utf8'));
  for (const [name, archive] of Object.entries(archives)) {
    const target = `file:${archive}`;
    if (manifest.workspaces?.catalog?.[name]) manifest.workspaces.catalog[name] = target;
    if (manifest.catalog?.[name]) manifest.catalog[name] = target;
    if (manifest.devDependencies?.[name]) manifest.devDependencies[name] = target;
    manifest.overrides = { ...manifest.overrides, [name]: target };
  }
  await writeFile(path, `${JSON.stringify(manifest, undefined, 2)}\n`);
}

async function proveDevKit(archives: Record<string, string>): Promise<void> {
  const since = performance.now();
  const project = join(root, `sk-stand-${process.pid}`);
  await run([generator, project, '--devkit'], root);
  await takeArchives(project, archives);
  await run(['bun', 'install'], project);
  await run(['bun', 'run', 'env:ensure'], project);
  await proveDevKitStand({ generated: project, env: Bun.env });
  report('the stand of StitchDevKit opens the page at the address it prints', since);
}

try {
  const since = performance.now();
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({
      private: true,
      dependencies: { 'create-stitchkit': `file:${create}` },
    }),
  );
  await run(['bun', 'install'], root);
  report('the archive is installed', since);
  // One after another: they hold and take the same usual ports.
  for (const database of ['none', 'sqlite', 'postgres'] as const) {
    await proveDatabase(database);
  }
  const site = performance.now();
  const { firstPageMs } = await proveSite({
    generator: [generator],
    workspace: root,
    env: Bun.env,
    ...(stitchkit && { stitchkit }),
  });
  report(`a site opens ${firstPageMs} ms after its command, and its form runs`, site);
  if (devkit && stitchkit) await proveDevKit({ stitchdevkit: devkit, stitchkit });
} finally {
  await rm(root, { recursive: true, force: true });
}
