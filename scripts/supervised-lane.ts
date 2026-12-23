/**
 * The supervised lane — the roles started directly in their own directories
 * (the exact execution shape DevKit systemd units use), explained by DevKit,
 * verified serving, and cleanly drained on SIGTERM.
 *
 * Everything this repository knows about supervised behaviour was found by
 * running it, not by reading it: a launcher between a supervisor and the role
 * made the stop signal arrive twice and collapsed a declared 15 s drain into
 * 1.3 ms; a workspace filter swallowed the signal entirely. Not one of those
 * is visible in a diff, and each one shipped.
 *
 * This lane scaffolds a project, builds it, validates its `devkit.config.ts`
 * with `bun run release:explain` and `bun run dev:explain`, starts each
 * declared production role directly in its own working directory with `PORT`
 * injected, sends `SIGTERM`, and requires both roles to exit 0 with the API
 * reporting a clean drain.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseProjectDeclaration } from '../packages/core/src/entrypoints/declaration';
import { builtByVerify } from './lane-build';
import {
  assertNothingSurvives,
  claimLaneDirectory,
  reapOnTermination,
  reapProcessesUnder,
  releaseLaneDirectory,
  stopProcessGroup,
  sweepAbandonedLaneProcesses,
  sweepAbandonedTemporaryDirectories,
} from './lane-processes';
import { buildStarter } from './starter-build';
import { createStarterLaneDatabase } from './starter-database';

const repositoryRoot = resolve(import.meta.dir, '..');

interface Spawned {
  exitCode: number;
  stdout: string;
  stderr: string;
}

async function capture(
  command: string[],
  cwd: string,
  env: Record<string, string | undefined>,
): Promise<Spawned> {
  const child = Bun.spawn(command, { cwd, env, stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exitCode, stdout, stderr };
}

async function run(
  command: string[],
  cwd: string,
  env: Record<string, string | undefined>,
): Promise<string> {
  const result = await capture(command, cwd, env);
  if (result.exitCode !== 0) {
    throw new Error(
      `${command.join(' ')} failed with exit code ${result.exitCode}\n${result.stdout}\n${result.stderr}`,
    );
  }
  return result.stdout;
}

function freePort(): number {
  const listener = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: { data: () => undefined },
  });
  const port = listener.port;
  listener.stop(true);
  return port;
}

async function waitFor(url: string, label: string): Promise<void> {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // Not up yet.
    }
    await Bun.sleep(500);
  }
  throw new Error(`${label} never became ready at ${url}`);
}

const swept = await sweepAbandonedLaneProcesses();
if (swept > 0) {
  console.log(
    `[supervised-lane] reaped ${swept} process(es) abandoned by an earlier run`,
  );
}
const reclaimed = await sweepAbandonedTemporaryDirectories();
if (reclaimed.length > 0) {
  console.log(
    `[supervised-lane] removed ${reclaimed.length} directory(ies) abandoned by an earlier run`,
  );
}

const workspace = await mkdtemp(join(tmpdir(), 'supervised-lane-'));
await claimLaneDirectory(workspace);

function laneEnvironment(): Record<string, string | undefined> {
  const bin = join(repositoryRoot, 'node_modules', '.bin');
  const path = Bun.env.PATH ? `${bin}:${Bun.env.PATH}` : bin;
  return { ...Bun.env, PATH: path };
}

const generated = join(workspace, 'supervised-lane');
let runningRoles: Array<{
  name: string;
  process: ReturnType<typeof Bun.spawn>;
  stdout: Promise<string>;
  stderr: Promise<string>;
}> = [];
let database: Awaited<ReturnType<typeof createStarterLaneDatabase>> | undefined;
let laneFailure: { error: unknown } | undefined;

const stopRunningRoles = async (): Promise<void> => {
  const current = runningRoles;
  runningRoles = [];
  await Promise.allSettled(current.map((role) => stopProcessGroup(role.process)));
};

reapOnTermination(async () => {
  await stopRunningRoles();
  await releaseLaneDirectory(workspace);
});

try {
  database = await createStarterLaneDatabase('target');
  const env = laneEnvironment();

  if (!builtByVerify(env)) {
    await run(['bun', '--filter', 'create-stitchkit', 'build'], repositoryRoot, env);
  }
  await run(
    [
      'bun',
      join(repositoryRoot, 'packages/create-stitchkit/dist/cli.js'),
      generated,
      '--no-install',
      '--display-name',
      'Supervised Lane',
    ],
    repositoryRoot,
    env,
  );

  const apiPort = freePort();
  const webPort = freePort();
  const apiOrigin = `http://127.0.0.1:${apiPort}`;
  const webOrigin = `http://127.0.0.1:${webPort}`;
  await writeFile(
    join(generated, '.env'),
    [
      'NODE_ENV=production',
      `DATABASE_URL=${database.url}`,
      `API_PORT=${apiPort}`,
      `WEB_PORT=${webPort}`,
      `INTERNAL_API_URL=${apiOrigin}`,
      `SMOKE_API_ORIGIN=${apiOrigin}`,
      `SMOKE_WEB_ORIGIN=${webOrigin}`,
      `PUBLIC_WEB_HOSTS=127.0.0.1:${webPort}`,
      'LOG_FORMAT=json',
      '',
    ].join('\n'),
  );

  await run(['bun', 'install'], generated, env);
  await run(['bun', 'run', 'db:setup'], generated, env);
  const build = await buildStarter(
    async () => {
      const result = await capture(['bun', 'run', 'build'], generated, env);
      return { exitCode: result.exitCode, output: `${result.stdout}\n${result.stderr}` };
    },
    { caches: [join(generated, 'packages/frontend/.next')] },
  );
  if (build.exitCode !== 0) {
    throw new Error(
      `bun run build failed with exit code ${build.exitCode}\n${build.output}`,
    );
  }

  // Validate the DevKit release and development declarations expand cleanly.
  await run(['bun', 'run', 'release:explain'], generated, env);
  await run(['bun', 'run', 'dev:explain'], generated, env);

  const declaration = parseProjectDeclaration(
    JSON.parse(await readFile(join(generated, 'project.json'), 'utf8')),
  );
  const rolePorts: Record<string, number> = { api: apiPort, web: webPort };

  for (const role of declaration.roles) {
    const command = role.commands.production;
    // A role that names no production command runs only in development.
    if (!command) continue;
    const port = rolePorts[role.name];
    if (port === undefined)
      throw new Error(`Unexpected role "${role.name}" in declaration`);
    const roleEnv: Record<string, string | undefined> = {
      ...env,
      NODE_ENV: 'production',
      DATABASE_URL: database.url,
      BIND_HOST: '127.0.0.1',
      PORT: String(port),
      API_PORT: String(apiPort),
      WEB_PORT: String(webPort),
      INTERNAL_API_URL: apiOrigin,
      PUBLIC_WEB_HOSTS: `127.0.0.1:${webPort}`,
      LOG_FORMAT: 'json',
    };
    const child = Bun.spawn([command.executable, ...command.args], {
      cwd: join(generated, role.workingDirectory ?? '.'),
      env: roleEnv,
      detached: true,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    runningRoles.push({
      name: role.name,
      process: child,
      stdout: new Response(child.stdout).text(),
      stderr: new Response(child.stderr).text(),
    });
  }

  await Promise.all([
    waitFor(`${apiOrigin}/health`, 'supervised API role'),
    waitFor(`${webOrigin}/en`, 'supervised web role'),
  ]);

  // THE POINT OF THE LANE. A stop asked via SIGTERM must run each role's own
  // shutdown directly and end with exit code 0.
  const startedRoles = runningRoles;
  runningRoles = [];
  for (const role of startedRoles) {
    role.process.kill('SIGTERM');
  }
  const results = await Promise.all(
    startedRoles.map(async (role) => {
      const exitCode = await role.process.exited;
      const [stdout, stderr] = await Promise.all([role.stdout, role.stderr]);
      return { name: role.name, exitCode, stdout, stderr };
    }),
  );

  for (const result of results) {
    if (result.exitCode !== 0) {
      throw new Error(
        `${result.name} exited with ${result.exitCode} on SIGTERM — a requested stop is a success\n${result.stdout}\n${result.stderr}`,
      );
    }
  }

  const apiResult = results.find((entry) => entry.name === 'api');
  const apiLog = apiResult?.stdout ?? '';
  const shutdown = /Shutdown (\w+)(?: \((\w+)\))? in ([\d.]+)ms/.exec(apiLog);
  if (!shutdown) {
    throw new Error(
      `The API role never reported how its shutdown ended. Without that line a forced shutdown and a clean one look identical from outside.\n${apiLog}`,
    );
  }
  const [, outcome, reason] = shutdown;
  if (outcome !== 'clean') {
    throw new Error(
      `The supervised API role shut down "${outcome}"${reason ? ` (${reason})` : ''} instead of draining. A launcher between the supervisor and the role, or a kill timeout below the role's budget, produces exactly this.`,
    );
  }

  console.log(
    `Supervised lane passed: ${startedRoles.map((role) => role.name).join(' and ')} validated with DevKit, answered, and stopped clean on SIGTERM with exit code 0`,
  );
} catch (error) {
  laneFailure = { error };
}

const cleanupFailures: unknown[] = [];
for (const step of [
  stopRunningRoles,
  async () => database?.dispose(),
  () => reapProcessesUnder(workspace),
  () => assertNothingSurvives(workspace),
]) {
  try {
    await step();
  } catch (error) {
    cleanupFailures.push(error);
  }
}
await rm(workspace, { recursive: true, force: true });

const failures = [...(laneFailure ? [laneFailure.error] : []), ...cleanupFailures];
if (failures.length === 1) throw failures[0];
if (failures.length > 1) {
  throw new AggregateError(
    failures,
    'The supervised lane failed, and so did its cleanup',
  );
}
