/**
 * The runtime gates, against a deployment this script owns.
 *
 * `runtime:smoke` and `e2e` check a RUNNING deployment, so a gate list has to
 * bring one up. A gate must not do so through `deploy`: deploying mutates the
 * target release and database, turning verification into a deployment.
 * A gate may not mutate a deployment; it may only create and destroy its own.
 *
 * So everything here is this run's and nothing else's: isolated child process
 * groups started directly from the declared role commands, its own ephemeral
 * ports and every address that names them, its own public-host allowlist, its
 * own database, and its own directory for what a role keeps in a file.
 *
 * The gate writes: the repository example's smoke posts a refresh that upserts.
 * It requires `ACCEPTANCE_DATABASE_URL`, distinct from the deployment's own
 * database. The deployment's URL is excluded from the child environment so no
 * role here can reach it.
 *
 * Arguments are passed to `e2e`: `bun run acceptance:local --project=chromium`.
 */
import { resolve } from 'node:path';
import { appDeclaration } from '../packages/config/src/declaration';
import { resolveAcceptanceDatabase } from './acceptance-database';
import { acceptanceEnvironment } from './acceptance-environment';
import { createAcceptanceState } from './acceptance-state';
import { awaitRolesAnswering, declaredRoleReadiness } from './readiness';
import { assertBuildArtifacts, runDeclaredReleaseSteps } from './release-steps';
import { deploymentEnvironment } from './tooling-env';

const root = resolve(import.meta.dir, '..');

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

let gate: ReturnType<typeof Bun.spawn> | undefined;

async function run(command: string[], env: Record<string, string>): Promise<void> {
  const child = Bun.spawn(command, {
    cwd: root,
    env,
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
  });
  gate = child;
  const exitCode = await child.exited;
  if (exitCode !== 0)
    throw new Error(`${command.join(' ')} failed with exit code ${exitCode}`);
}

type RoleProcess = {
  readonly name: string;
  readonly pid: number;
  readonly exited: Promise<number>;
};

function startDeclaredRoles(env: Record<string, string>): RoleProcess[] {
  return appDeclaration.roles.flatMap((role) => {
    const command = role.commands.production;
    // A role that names no production command runs only in development.
    if (!command) return [];
    const port = role.listener ? env[role.listener.portVariable] : undefined;
    const roleEnv = port ? { ...env, PORT: port } : env;
    const child = Bun.spawn([command.executable, ...command.args], {
      cwd: resolve(root, role.workingDirectory ?? '.'),
      env: roleEnv,
      detached: true,
      stdin: 'ignore',
      stdout: 'inherit',
      stderr: 'inherit',
    });
    return [{ name: role.name, pid: child.pid, exited: child.exited }];
  });
}

async function stopRoleProcesses(processes: RoleProcess[]): Promise<void> {
  await Promise.allSettled(
    processes.map(async (role) => {
      try {
        process.kill(-role.pid, 'SIGTERM');
      } catch {
        return;
      }
      const exited = await Promise.race([
        role.exited.then(() => true),
        Bun.sleep(10_000).then(() => false),
      ]);
      if (!exited) {
        try {
          process.kill(-role.pid, 'SIGKILL');
        } catch {
          // Process group already exited.
        }
        await role.exited;
      }
    }),
  );
}

assertBuildArtifacts();

const apiPort = freePort();
const webPort = freePort();
const base = deploymentEnvironment(root);
// Before anything starts, and before the deployment's own URL is copied into
// the child environment: a refusal here costs a message, a missing one costs
// rows in someone's database.
const databaseUrl = resolveAcceptanceDatabase(base);

let running: RoleProcess[] = [];
const state = createAcceptanceState(async () => {
  const processes = running;
  running = [];
  gate?.kill();
  await stopRoleProcesses(processes);
});
const environment = acceptanceEnvironment(base, {
  apiPort,
  webPort,
  databaseUrl,
  stateDirectory: state.directory,
});

// Boxed, so a thrown `undefined` is still recorded as a failure.
let failure: { error: unknown } | undefined;
try {
  // The declared migrations, against the acceptance database. A deployment is
  // brought to its source before its roles start — that is a property of this
  // deployment too, and skipping it here would mean the gates run against
  // whatever schema the throwaway database happened to have.
  await runDeclaredReleaseSteps(environment);
  running = startDeclaredRoles(environment);
  await awaitRolesAnswering(declaredRoleReadiness(appDeclaration, environment));
  await run(['bun', 'run', 'runtime:smoke'], environment);
  await run(['bun', 'run', 'e2e', ...Bun.argv.slice(2)], environment);
  await stopRoleProcesses(running);
  running = [];
  const closed = { ...environment, SERVICE_SURFACES: 'closed' };
  running = startDeclaredRoles(closed);
  await awaitRolesAnswering(declaredRoleReadiness(appDeclaration, closed));
  await run(['bun', 'run', 'surfaces:closed'], closed);
  console.log(
    `Local acceptance passed: ${appDeclaration.roles.map((role) => role.name).join(' and ')} answered on ephemeral ports, both runtime gates are green, and the service surfaces close`,
  );
} catch (error) {
  failure = { error };
}

const cleanupFailures: unknown[] = [];
try {
  await state.release();
} catch (error) {
  cleanupFailures.push(error);
}

const failures = [...(failure ? [failure.error] : []), ...cleanupFailures];
if (failures.length === 1) throw failures[0];
if (failures.length > 1) {
  throw new AggregateError(failures, 'Local acceptance failed, and so did its cleanup');
}
