import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { freePorts, moveToFreePorts, portsIn, withPorts } from './local-ports';

/**
 * Writes `.env` from `.env.example` when there is none, with two ports that are free on
 * this machine, so a second project starts beside the first. A `.env` that exists is never
 * touched. The framework repository keeps the example as `_env.example`.
 *
 * It imports nothing of the framework, because a project created with `--no-install` may
 * write its `.env` before anything is installed. It is synchronous because
 * `playwright.config.ts` calls it while it loads.
 */
export function ensureLocalEnvironment(root: string): void {
  const destination = resolve(root, '.env');
  if (existsSync(destination)) return;
  const published = resolve(root, '.env.example');
  const example = readFileSync(
    existsSync(published) ? published : resolve(root, '_env.example'),
    'utf8',
  );
  writeFileSync(
    destination,
    portsIn(example) ? withPorts(example, freePorts()) : example,
  );
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, '..');
  ensureLocalEnvironment(root);
  if (process.argv[2] === 'ports') {
    const { web, api } = moveToFreePorts(root);
    process.stdout.write(
      `.env now has port ${web} for the web role and ${api} for the API.\n`,
    );
  }
}
