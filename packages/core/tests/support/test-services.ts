/**
 * The services that tests install in the real systemd. systemd starts them again for ever, so a run
 * that ends before its own removal leaves them running: eight of them once started twice a second for
 * nine hours. A run that is told to end removes its own; what a killed one leaves, the next removes.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { probeProcessOwner } from '../../src/entrypoints/process';
import {
  createSystemdService,
  type SystemdHostAdapter,
} from '../../src/entrypoints/service-host';
import { errnoOf } from '../../src/internal/errno';
import { hostCommandEnv } from '../../src/service-host/host-adapter';

type Scope = 'system' | 'user';

/** What an installation writes beside the unit first, and removes when it is through. */
const CHANGE = '.change';

const unitsOf = (scope: Scope) =>
  scope === 'system' ? '/etc/systemd/system' : join(homedir(), '.config/systemd/user');

const installed = new Map<string, Scope>();

function removeAtOnce(): void {
  for (const scope of ['user', 'system'] as const) {
    const names = [...installed].flatMap(([name, of]) => (of === scope ? [name] : []));
    if (names.length === 0) continue;
    const units = names.map((name) => `${name}.service`);
    const systemctl = (...args: string[]) =>
      spawnSync(
        '/usr/bin/systemctl',
        [...(scope === 'user' ? ['--user'] : []), ...args],
        {
          env: hostCommandEnv(),
          stdio: 'ignore',
          timeout: 5_000,
        },
      );
    systemctl('disable', '--now', '--no-block', '--', ...units);
    systemctl('kill', '--signal=SIGKILL', '--', ...units);
    for (const unit of units)
      for (const file of [unit, `${unit}${CHANGE}`])
        rmSync(join(unitsOf(scope), file), { force: true });
    systemctl('daemon-reload');
    // One that was killed is remembered as failed, also without its file.
    systemctl('reset-failed', '--', ...units);
  }
}

/** Call it before the service of this name can exist. A run that is told to end removes it. */
export function trackTestService(name: string, scope: Scope): void {
  if (installed.size === 0)
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const)
      process.once(signal, () => {
        removeAtOnce();
        process.kill(process.pid, signal);
      });
  installed.set(name, scope);
}

/** Empty when the run beside this one has removed it meanwhile. */
function readUnit(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return '';
    throw error;
  }
}

/** Removes what runs before this one left; the services of a run that still goes on stay. */
export async function removeLeftTestServices(
  scope: Scope,
  adapter: SystemdHostAdapter,
): Promise<void> {
  const left = /^(stitchkit-test-(\d+)-[\w-]+)\.service(\.change)?$/;
  // Each run has a directory of its own below this one, so `tmpdir()` alone names no other run.
  const temporary = [realpathSync('/tmp'), tmpdir()];
  const units = unitsOf(scope);
  for (const file of existsSync(units) ? readdirSync(units) : []) {
    const [, name, pid, change] = left.exec(file) ?? [];
    if (name === undefined) continue;
    const { liveness } = await probeProcessOwner(Number(pid), undefined);
    if (change) {
      // Beside a unit it goes with it.
      if (liveness === 'gone' && !existsSync(join(units, `${name}.service`)))
        rmSync(join(units, file), { force: true });
      continue;
    }
    const unit = readUnit(join(units, file));
    // The file of the test, which a shell may run; a unit writes `$` twice.
    const path = /^ExecStart=(.+)$/m
      .exec(unit)?.[1]
      ?.replaceAll('$$', '$')
      .split(/["\s]+/)
      .find((word) => temporary.some((directory) => word.startsWith(directory + sep)));
    if (path === undefined) continue;
    // The number of an ended process is given to another one, but its directory is gone then.
    if (liveness !== 'gone' && existsSync(dirname(path))) continue;
    await createSystemdService({
      ...{ name, scope, adapter, program: { path } },
      // It was started with more words, so the file alone is not the same command line.
      movedFrom: [path],
      unit: { description: 'StitchKit test' },
      ready: async () => 'current',
    }).uninstall();
  }
}
