/** What systemd has under the name of a service, and whose it is. */
import { access } from 'node:fs/promises';
import { dirname } from 'node:path';
import { errnoOf } from '../internal/errno';
import {
  checkSystemdUnit,
  type SystemdHostAdapter,
  type SystemdUnitCheckResult,
} from './systemd-inspect';
import { reachSystemdManager } from './systemd-manager';
import { type SystemdScope, SystemdUnitError } from './systemd-render-shared';
import type { SystemdServiceOptions } from './systemd-service-contract';
import { assertNoForeignUnit } from './systemd-unit-ops';

/** A service as it was found. */
export interface SystemdStanding {
  readonly check: SystemdUnitCheckResult;
  /** The systemd that keeps it starts with the machine. */
  readonly lingers: boolean;
  readonly running: boolean;
  /** systemd neither runs it nor is on the way to start it again. */
  readonly stopped: boolean;
  /** The unit file; `undefined` when there is none. */
  readonly standing: string | undefined;
}

/** The files a command line starts with: the program, and the script when that is an interpreter. */
const filesOf = (command: readonly string[]) => {
  const end = command.findIndex((part) => !part.startsWith('/'));
  return command.slice(0, end === -1 ? undefined : end);
};

/** The command line of a unit file, unquoted. */
export function commandOf(unit: string, home: string): string[] {
  const line = /^ExecStart=(.*)$/m.exec(unit)?.[1] ?? '';
  const words = line.matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g);
  return [...words].map(([, quoted, plain = ''], index) => {
    const word = (quoted?.replaceAll(/\\(.)/g, '$1') ?? plain)
      .replace(/^%h(?=\/)/, home)
      .replaceAll('%%', '%');
    // In the path of the program it is no sign of a variable.
    return index === 0 ? word : word.replaceAll('$$', '$');
  });
}

/** Whether a file of a unit's command line is no longer there, so that nobody can uninstall it. */
async function isGone(files: readonly string[]): Promise<boolean> {
  const missing = files.map((file) =>
    access(file).then(
      () => false,
      (error: unknown) => errnoOf(error) === 'ENOENT',
    ),
  );
  return (await Promise.all(missing)).includes(true);
}

/** Reads the service, and refuses the one of somebody else. */
export async function readSystemdStanding({
  name,
  unit,
  content,
  mayAsk,
  command,
  home,
  named,
  movedFrom = [],
}: Pick<SystemdServiceOptions, 'name' | 'movedFrom'> & {
  readonly unit: {
    readonly unitName: string;
    readonly unitPath: string;
    readonly scope: SystemdScope;
    readonly adapter: SystemdHostAdapter;
  };
  readonly content: string;
  /** The program and its arguments, without the names of its processes. */
  readonly command: readonly [string, ...string[]];
  readonly home: string;
  /** Where the program has the names of its processes. */
  readonly named: string;
  /** Ask that the systemd of a user starts with the machine. */
  readonly mayAsk: boolean;
}): Promise<SystemdStanding> {
  const { adapter, scope, unitName, unitPath } = unit;
  const lingers = await reachSystemdManager({ scope, adapter, mayAsk });
  const check = await checkSystemdUnit({
    ...{ ...unit, expectedContent: content, acceptDropIns: true },
  });
  if (check.foreignDropIns.length > 0)
    throw new SystemdUnitError(
      'FOREIGN_DROP_IN',
      `The service ${name} is started as ${check.foreignDropIns.join(', ')} says, not by its unit. Remove ExecStart there first.`,
      { foreignDropIns: check.foreignDropIns },
    );
  assertNoForeignUnit(unitName, unitPath, check);
  const bytes = await adapter.readFile(unitPath);
  const standing = bytes === null ? undefined : new TextDecoder().decode(bytes);
  const mine = filesOf(command);
  const started = standing === undefined ? mine : filesOf(commandOf(standing, home));
  // The program under one of its names is the program.
  const theirs = started.map((file) => (dirname(file) === named ? command[0] : file));
  const isOurs =
    theirs.join() === mine.join() ||
    movedFrom.some((program) => started.includes(program)) ||
    (await isGone(started));
  if (!isOurs)
    throw new SystemdUnitError(
      'FOREIGN_OWNER',
      `The service ${name} already runs ${started.join(' ')}, not ${mine.join(' ')}. Uninstall it there first.`,
    );
  const running = check.activeState === 'active' && check.mainPid !== null;
  const stopped = ['inactive', 'failed'].includes(check.activeState ?? '');
  return { check, lingers, running, standing, stopped };
}
