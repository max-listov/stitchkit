import { resolve } from 'node:path';
import { z } from 'zod';
import { appDeclaration } from '../packages/config/src/declaration';
import { assertUsableEnvironment, ensureLocalEnvironment } from './local-env';
import { awaitRolesAnswering, declaredRoleReadiness } from './readiness';
import { runDeclaredReleaseSteps } from './release-steps';
import { inheritToolingEnvironment } from './tooling-env';

const root = resolve(import.meta.dir, '..');

/**
 * This application's development processes, named from the declaration. PM2 is
 * one daemon per user, shared with every other project on the machine; `dev`,
 * `dev:logs` and `dev:stop` address these names and nothing else.
 */
const developmentProcesses = appDeclaration.roles.map(
  (role) => `${appDeclaration.identity.slug}-${role.name}-dev`,
);

async function run(
  command: string[],
  environment?: Record<string, string>,
  output: 'inherit' | 'ignore' = 'inherit',
): Promise<void> {
  const child = Bun.spawn(command, {
    cwd: root,
    env: environment ? inheritToolingEnvironment(environment) : undefined,
    stdin: 'inherit',
    // `ignore` is for PM2 commands that print the table of EVERY process in the daemon.
    // Their errors still reach stderr, and the exit code still decides.
    stdout: output,
    stderr: 'inherit',
  });
  const exitCode = await child.exited;
  if (exitCode !== 0) throw new Error(`${command.join(' ')} failed with exit code ${exitCode}`);
}

export async function runDevelopment(environment?: Record<string, string>): Promise<void> {
  ensureLocalEnvironment(root);
  // Before pm2, before anything: an unusable environment is the reader's problem to fix, and
  // making them read a supervisor error first only delays the sentence that matters.
  assertUsableEnvironment(
    root,
    appDeclaration.env.variables.map((variable) => variable.name),
  );
  assertToolAvailable('pm2', 'Install PM2 with `bun add --global pm2`, then rerun.');
  await run(['pm2', 'ping'], undefined, 'ignore');
  const environmentForRun = await developmentEnvironment(environment);
  // Kept for an environment supplied from the shell rather than from `.env`, which the file
  // check above cannot see.
  if (environmentForRun.DATABASE_URL?.includes('USER:PASSWORD')) {
    throw new Error(
      'DATABASE_URL still contains the starter placeholder. Create a PostgreSQL database, update DATABASE_URL in .env, then rerun `bun run dev`.',
    );
  }
  await assertPortsAvailable(environmentForRun);
  // The generated client is a BUILD artifact; applying migrations is a RELEASE
  // step the declaration owns. Development runs the same release step as
  // production, so the two paths cannot drift on what 'up to date' means.
  await run(['bun', 'run', 'db:generate'], environmentForRun);
  await runDeclaredReleaseSteps(environmentForRun);
  await run(
    ['pm2', 'startOrReload', 'ecosystem.dev.config.cjs', '--update-env'],
    environmentForRun,
    'ignore',
  );
}

/** `bun run dev:stop`: remove this application's development processes, and only them. */
async function stopDevelopment(): Promise<void> {
  assertToolAvailable('pm2', 'Install PM2 with `bun add --global pm2`, then rerun.');
  const registered = await registeredPm2Names();
  const running = developmentProcesses.filter((name) => registered.has(name));
  if (running.length === 0) {
    console.log(`${appDeclaration.identity.name} has no development processes running`);
    return;
  }
  await run(['pm2', 'delete', ...running], undefined, 'ignore');
  console.log(`Stopped ${running.join(', ')}`);
}

/** `bun run dev:logs`: follow this application's development processes, and only them. */
async function followDevelopmentLogs(): Promise<void> {
  assertToolAvailable('pm2', 'Install PM2 with `bun add --global pm2`, then rerun.');
  await run(['pm2', 'logs', `/^(${developmentProcesses.join('|')})$/`]);
}

/**
 * Fail fast with the offending variable when a port is held by a FOREIGN
 * process. A rerun of `bun run dev` reloads this app's own PM2 processes while
 * they still hold the ports, so the probe is skipped once they are registered.
 */
async function assertPortsAvailable(environment: Record<string, string>): Promise<void> {
  const registered = await registeredPm2Names();
  if (developmentProcesses.some((name) => registered.has(name))) return;
  // Which ports to probe comes from the declaration, not from a second list
  // of variable names here: a new role is covered by declaring it.
  for (const role of appDeclaration.roles) {
    if (!role.listener) continue;
    const variable = role.listener.portVariable;
    assertPortFree(Number(environment[variable]), variable);
  }
}

async function registeredPm2Names(): Promise<Set<string>> {
  const child = Bun.spawn(['pm2', 'jlist'], { cwd: root, stdout: 'pipe', stderr: 'ignore' });
  const output = await new Response(child.stdout).text();
  await child.exited;
  const parsed = z.array(z.object({ name: z.string() })).safeParse(safeJsonParse(output));
  return new Set(parsed.success ? parsed.data.map((entry) => entry.name) : []);
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function assertPortFree(port: number, variable: string): void {
  try {
    const listener = Bun.listen({
      hostname: '127.0.0.1',
      port,
      socket: { data: () => undefined },
    });
    listener.stop(true);
  } catch {
    throw new Error(
      `Port ${port} (${variable}) is already in use by another process. Pick a free port in .env and update the SMOKE_* origins that embed it.`,
    );
  }
}

function assertToolAvailable(command: string, instruction: string): void {
  if (!Bun.which(command)) throw new Error(`${command} is required. ${instruction}`);
}

/**
 * The validated environment the development processes run with.
 *
 * Every variable the DECLARATION names, and no hand-written list beside it: a
 * separate list can omit a role's port variable, turning a missing binding into
 * `Number(undefined)` and a misleading `Port NaN (WORKER_PORT) is already in use`.
 * Reading the declaration keeps missing bindings distinct from occupied ports.
 */
export async function developmentEnvironment(
  overrides: Record<string, string> = {},
): Promise<Record<string, string>> {
  const { env } = await import('../packages/config/src/server');
  const validated: Record<string, unknown> = env;
  const declared: Record<string, string> = {};
  for (const variable of appDeclaration.env.variables) {
    const value = validated[variable.name];
    if (value !== undefined) declared[variable.name] = String(value);
  }
  return { ...declared, ...overrides };
}

/** Start (or reload) the processes and report where they answer once every role does. */
async function startAndReport(): Promise<void> {
  await runDevelopment();
  const environment = await developmentEnvironment();
  const roles = declaredRoleReadiness(appDeclaration, environment);
  // The supervisor returns at spawn; a development build needs time before it
  // listens. Report readiness only after every role answers so the next gate
  // can connect.
  await awaitRolesAnswering(roles);
  console.log(`${appDeclaration.identity.name} development processes are running`);
  for (const role of roles) console.log(`${role.name}: ${role.url}`);
  console.log(`\nUnder PM2 as ${developmentProcesses.join(', ')}.`);
  console.log('Logs: bun run dev:logs · Stop: bun run dev:stop');
}

const commands: Record<string, () => Promise<void>> = {
  start: startAndReport,
  stop: stopDevelopment,
  logs: followDevelopmentLogs,
};

if (import.meta.main) {
  const name = Bun.argv[2] ?? 'start';
  const command = commands[name];
  if (!command) {
    throw new Error(
      `Unknown dev command: ${name} (choose one of: ${Object.keys(commands).join(', ')})`,
    );
  }
  await command();
}
