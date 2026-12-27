/**
 * The supervised lane: a new project run by somebody else, and by itself.
 *
 * Everything this repository knows about supervised behaviour was found by
 * running it, not by reading it: a launcher between a supervisor and the role
 * made the stop signal arrive twice and collapsed a declared 15 s drain into
 * 1.3 ms; a workspace filter swallowed the signal entirely. Not one of those
 * is visible in a diff, and each one shipped.
 *
 * First each declared production role is started directly in its own working
 * directory, the way a systemd unit starts it, on ports `.env` does not name and
 * with the addresses in the variables a supervisor passes. The page, the API and
 * the socket must answer, and `SIGTERM` must end both roles with exit 0 and the
 * API reporting a clean drain. Then the project starts itself with `bun run
 * start` and `bun run dev` (`starter-stand.ts`), and takes StitchDevKit and
 * gives it back.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseProjectDeclaration } from '../packages/core/src/entrypoints/declaration';
import { readEnvFile } from '../packages/core/src/entrypoints/env/file';
import { ephemeralPort } from '../packages/create-stitchkit/template/scripts/free-ports';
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
import { expectAnswers, proveDevKitAdded, proveStandAlone } from './starter-stand';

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

const generated = join(workspace, `supervised-lane-${process.pid}`);
let runningRoles: Array<{
  name: string;
  process: ReturnType<typeof Bun.spawn>;
  stdout: Promise<string>;
  stderr: Promise<string>;
}> = [];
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
  const env = { ...Bun.env };

  if (!builtByVerify(env)) {
    await run(['bun', '--filter', 'create-stitchkit', 'build'], repositoryRoot, env);
  }
  const generator = join(repositoryRoot, 'packages/create-stitchkit/dist/cli.js');
  await run(
    ['bun', generator, generated, '--no-install', '--display-name', 'Supervised Lane'],
    repositoryRoot,
    env,
  );

  const apiPort = ephemeralPort();
  const webPort = ephemeralPort([apiPort]);
  const apiOrigin = `http://127.0.0.1:${apiPort}`;
  const webOrigin = `http://127.0.0.1:${webPort}`;
  await writeFile(
    join(generated, '.env'),
    [
      'NODE_ENV=production',
      // Ports of nobody: a role answers where its supervisor put it.
      `API_PORT=${ephemeralPort([apiPort, webPort])}`,
      `WEB_PORT=${ephemeralPort([apiPort, webPort])}`,
      'LOG_FORMAT=json',
      '',
    ].join('\n'),
  );

  await run(['bun', 'install'], generated, env);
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
      ...readEnvFile(join(generated, '.env'), { required: true }).values,
      BIND_HOST: '127.0.0.1',
      PORT: String(port),
      PUBLIC_URL: `http://127.0.0.1:${port}`,
      API_URL: apiOrigin,
      API_PUBLIC_URL: apiOrigin,
      WEB_URL: webOrigin,
      WEB_PUBLIC_URL: webOrigin,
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
  await expectAnswers(webOrigin, apiOrigin);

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

  await proveStandAlone({ generated, env });
  await proveDevKitAdded({ generated, generator, env });

  console.log(
    `Supervised lane passed: ${startedRoles.map((role) => role.name).join(' and ')} answered under a supervisor and stopped clean on SIGTERM with exit code 0; \`bun run start\` and \`bun run dev\` ran them alone on free ports; StitchDevKit was added, its stand answered, and it was removed`,
  );
} catch (error) {
  laneFailure = { error };
}

const cleanupFailures: unknown[] = [];
for (const step of [
  stopRunningRoles,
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
