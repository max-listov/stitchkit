import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { appDeclaration } from '@app/config/declaration';
import type { ApplicationHandle } from 'stitchkit/application';
import { z } from 'zod';
import { isFree } from './free-ports';
import { ensureLocalEnvironment } from './local-env';
import { declaredRoleReadiness, type RoleReadiness } from './readiness';
import { assertBuildArtifacts } from './release-steps';
import { declaredRoles, type RoleMode } from './roles';
import { deploymentEnvironment } from './tooling-env';

/**
 * `bun run dev` and `bun run start`: the whole application in this terminal,
 * and the address to open. It needs Bun, and the database
 * server when the project has one, nothing else.
 *
 * What a person would otherwise find out from an error page is said before a
 * role starts: `.env` exists, the build is there, and the ports are free. What is wrong with
 * the database the API role says itself, before it answers.
 */
const root = resolve(import.meta.dir, '..');

function requestedMode(): RoleMode {
  const mode = Bun.argv[2];
  if (mode === 'development' || mode === 'production') return mode;
  throw new Error(`Run mode must be "development" or "production", received "${mode}".`);
}

async function refuseTakenPorts(roles: readonly RoleReadiness[]): Promise<void> {
  const taken: string[] = [];
  for (const role of roles) {
    const { port } = new URL(role.url);
    if (!(await isFree(Number(port))))
      taken.push(`port ${port} of the ${role.name} role`);
  }
  if (taken.length === 0) return;
  throw new Error(
    `Cannot start: ${taken.join(' and ')} is taken, by this application or by another program.\n` +
      'Stop what holds it, or run `bun run env:ports` to give this project free ports.',
  );
}

const ManifestScriptsSchema = z.looseObject({
  scripts: z.record(z.string(), z.string()).optional(),
});

async function generateCode(): Promise<void> {
  const { scripts } = ManifestScriptsSchema.parse(
    JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')),
  );
  if (!scripts?.generate) return;
  const child = Bun.spawn(['bun', 'run', 'generate'], {
    cwd: root,
    stdout: 'ignore',
    stderr: 'pipe',
  });
  const reason = await new Response(child.stderr).text();
  if ((await child.exited) !== 0) {
    throw new Error(`The generated code was not written.\n${reason}`);
  }
}

/**
 * One Ctrl-C arrives more than once: from the terminal, and from `bun run`, which
 * passes it on. The copies come within milliseconds; a later one is a person who
 * does not want to wait, and the roles end with this process.
 */
function stopOnSignal(application: ApplicationHandle): void {
  let askedAt: number | undefined;
  const stop = async (): Promise<void> => {
    if (askedAt !== undefined) {
      if (performance.now() - askedAt > 100) process.exit(1);
      return;
    }
    askedAt = performance.now();
    const { outcome } = await application.shutdown();
    process.exit(outcome === 'clean' ? 0 : 1);
  };
  for (const signal of ['SIGINT', 'SIGTERM'] satisfies NodeJS.Signals[]) {
    process.on(signal, () => {
      stop().catch((error) => {
        console.error('Stopping failed.', error);
        process.exit(1);
      });
    });
  }
}

async function main(): Promise<void> {
  const mode = requestedMode();
  ensureLocalEnvironment(root);
  if (mode === 'production') assertBuildArtifacts();
  const environment = deploymentEnvironment(root);
  const addresses = declaredRoleReadiness(appDeclaration, environment);
  await refuseTakenPorts(addresses);
  if (mode === 'development') await generateCode();

  const application = declaredRoles(mode, environment);
  stopOnSignal(application);
  await application.start();

  const width = Math.max(...addresses.map((role) => role.name.length));
  console.log('');
  for (const role of addresses.toReversed()) {
    console.log(`  ${role.name.padEnd(width)}  ${new URL(role.url).origin}`);
  }
  console.log('\n  Ctrl-C stops both.\n');
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
