import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  portsIn,
  withPorts,
} from '../packages/create-stitchkit/template/scripts/local-ports';

/**
 * Whether two environments say the same, apart from which ports were free. Each `.env` is written
 * with two ports that are free at that moment, and a neighbour on the machine may take one of them
 * between the first and the second.
 */
export function isSameEnvironment(first: string, second: string): boolean {
  const ports = portsIn(first);
  if (!ports || !portsIn(second)) return first === second;
  return withPorts(first, ports) === withPorts(second, ports);
}

/**
 * A fresh clone carries no `.env`. Both the plain `env:ensure` path and the tooling entry
 * (`runtime:smoke` / `e2e` validate through loadToolingEnv) must self-heal it with the RENDERED
 * application identity before validating anything.
 */
export async function proveSecondDeveloper(
  generated: string,
  run: (command: string[], cwd: string) => Promise<unknown>,
): Promise<void> {
  const environment = join(generated, '.env');
  await rm(environment, { force: true });
  await run(['bun', 'run', 'env:ensure'], generated);
  const healed = await readFile(environment, 'utf8');
  if (healed.includes('stitchkit_starter')) {
    throw new Error(
      'env:ensure rendered the neutral identity instead of the application identity',
    );
  }
  await rm(environment, { force: true });
  await run(
    [
      'bun',
      '-e',
      "import { loadToolingEnv } from './scripts/tooling-env.ts'; loadToolingEnv();",
    ],
    generated,
  );
  if (!isSameEnvironment(healed, await readFile(environment, 'utf8'))) {
    throw new Error('the tooling entry healed a different environment than env:ensure');
  }
}
