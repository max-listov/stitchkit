import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The two ports of this checkout, and `.env` is the only place that holds them:
 * every address follows from them (`packages/config/src/addresses.ts`).
 *
 * No dependencies, like `local-env.ts`: a project created with `--no-install`
 * writes its `.env` before anything is installed.
 */
export interface LocalPorts {
  web: number;
  api: number;
}

/** What an environment file says, or nothing when it does not name both. */
export function portsIn(environment: string): LocalPorts | undefined {
  const web = /^WEB_PORT=(\d+)\s*$/m.exec(environment)?.[1];
  const api = /^API_PORT=(\d+)\s*$/m.exec(environment)?.[1];
  return web && api ? { web: Number(web), api: Number(api) } : undefined;
}

/** The same environment on other ports. */
export function withPorts(environment: string, to: LocalPorts): string {
  return environment
    .replace(/^WEB_PORT=\d+\s*$/m, `WEB_PORT=${to.web}`)
    .replace(/^API_PORT=\d+\s*$/m, `API_PORT=${to.api}`);
}

/**
 * Two free ports of this machine. In a process of its own, because asking is
 * asynchronous and `playwright.config.ts` creates `.env` synchronously, on Node.
 */
export function freePorts(): LocalPorts {
  const script = resolve(dirname(fileURLToPath(import.meta.url)), 'free-ports.ts');
  const asked = spawnSync('bun', [script], { encoding: 'utf8' });
  const [web, api] = (asked.stdout ?? '').trim().split(' ').map(Number);
  if (asked.status !== 0 || !web || !api) {
    throw new Error(
      `Could not find two free ports: ${asked.error?.message ?? asked.stderr.trim()}`,
      { cause: asked.error },
    );
  }
  return { web, api };
}

/** Moves an existing `.env` to free ports. */
export function moveToFreePorts(root: string): LocalPorts {
  const file = resolve(root, '.env');
  const environment = readFileSync(file, 'utf8');
  if (!portsIn(environment)) {
    throw new Error(`${file} does not name both WEB_PORT and API_PORT.`);
  }
  const ports = freePorts();
  writeFileSync(file, withPorts(environment, ports));
  return ports;
}
