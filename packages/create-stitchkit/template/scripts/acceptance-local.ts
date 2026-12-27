/**
 * The runtime gates, against a deployment this script owns.
 *
 * `runtime:smoke` and `e2e` check a RUNNING deployment, so a gate list has to
 * bring one up. A gate must not do so through `deploy`: deploying mutates the
 * target release and database, turning verification into a deployment.
 * A gate may not mutate a deployment; it may only create and destroy its own.
 *
 * So everything here is this run's and nothing else's: the declared roles
 * under an owner of its own (`roles.ts`), its own ephemeral
 * ports and every address that names them, its own public-host allowlist, its
 * own database, and its own directory for what a role keeps in a file.
 *
 * The gate may write.
 * A database server gives it a database of its own (`acceptance-database.ts`), and the
 * deployment's is not in the environment of a role here.
 *
 * Arguments are passed to `e2e`: `bun run acceptance:local --project=chromium`.
 */
import { resolve } from 'node:path';
import type { ApplicationHandle } from 'stitchkit/application';
import { appDeclaration } from '../packages/config/src/declaration';
import { acceptanceDatabase } from './acceptance-database';
import { acceptanceEnvironment } from './acceptance-environment';
import { createAcceptanceState } from './acceptance-state';
import { ephemeralPort } from './free-ports';
import { assertBuildArtifacts, runDeclaredReleaseSteps } from './release-steps';
import { declaredRoles } from './roles';
import { deploymentEnvironment } from './tooling-env';

const root = resolve(import.meta.dir, '..');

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

assertBuildArtifacts();

const apiPort = ephemeralPort();
const webPort = ephemeralPort([apiPort]);
const base = deploymentEnvironment(root);
// Before anything starts: a refusal here costs a message, a missing one costs
// rows in someone's database.
const database = acceptanceDatabase(base);

let running: ApplicationHandle | undefined;

async function startRoles(env: Record<string, string>): Promise<void> {
  running = declaredRoles('production', env);
  await running.start();
}

async function stopRoles(): Promise<void> {
  const roles = running;
  running = undefined;
  await roles?.shutdown();
}

const state = createAcceptanceState(async () => {
  gate?.kill();
  await stopRoles();
});
const environment = acceptanceEnvironment(base, {
  apiPort,
  webPort,
  database,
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
  await startRoles(environment);
  await run(['bun', 'run', 'runtime:smoke'], environment);
  await run(['bun', 'run', 'e2e', ...Bun.argv.slice(2)], environment);
  await stopRoles();
  const closed = { ...environment, SERVICE_SURFACES: 'closed' };
  await startRoles(closed);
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
