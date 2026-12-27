/** The units of a systemd made for tests: what `systemctl` changes and says. */
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { computeSha256Hex } from '../../service-host/artifact-manifest';
import type { SystemdCommandResult } from '../../service-host/systemd-inspect';
import { commandOf } from '../../service-host/systemd-standing';

/** A unit of a systemd made by `createTestSystemd`. */
export interface TestSystemdUnit {
  /** With its ending: `home.service`. */
  readonly name: string;
  /** Its file. */
  readonly path: string;
  /** What it starts, as the unit said when systemd read it; empty for a timer. */
  readonly program: string;
  readonly args: readonly string[];
  /** Its process; a test sets `null` for a program that has ended by itself. */
  pid: number | null;
  /** Whether it starts with the machine: `systemctl enable` has made its links. */
  readonly enabled: boolean;
  /** Whether it runs. A timer that was started runs too, and has no process. */
  readonly active: boolean;
}

interface Unit {
  readonly shown: TestSystemdUnit;
  /** What systemd read; `undefined` once a reload found no file. */
  loaded: string | undefined;
  /** It was started and nobody has stopped it. */
  wanted: boolean;
  lastExit: number;
}

/** Above every process ID that Linux gives, so none of them is a real process. */
const FIRST_PID = 5_000_000;
/** What systemd says of a program it could not start. */
const NO_PROGRAM = 203;

const said = (stdout = '', exitCode = 0): SystemdCommandResult => ({
  ...{ exitCode, stdout, stderr: '' },
});
const refused = (stderr: string, exitCode: number): SystemdCommandResult => ({
  ...{ exitCode, stdout: '', stderr },
});

const textOf = (path: string) => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
};

/** Which file stands at a path, and what is in it. */
const fileAt = (path: string) => {
  try {
    return `${statSync(path).ino} ${computeSha256Hex(readFileSync(path))}`;
  } catch {
    return undefined;
  }
};

const isTimer = (name: string) => name.endsWith('.timer');

const stands = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/** The links `systemctl enable` makes for a unit, as its `[Install]` says. */
const linksOf = (unit: string, path: string) =>
  [...unit.matchAll(/^(WantedBy|RequiredBy)=(.*)$/gm)].flatMap(([, kind, targets = '']) =>
    targets
      .split(/\s+/)
      .filter(Boolean)
      .map((target) =>
        join(
          dirname(path),
          `${target}.${kind === 'WantedBy' ? 'wants' : 'requires'}`,
          basename(path),
        ),
      ),
  );

export function createUnits(on: {
  started(unit: TestSystemdUnit): void;
  stopped(unit: TestSystemdUnit): void;
}) {
  const units = new Map<string, TestSystemdUnit>();
  const known = new Map<string, Unit>();
  /** Where a unit file was written: systemd looks there. */
  const directories = new Set<string>();
  /** The file each process was started from. */
  const startedFrom = new Map<number, string | undefined>();
  let nextPid = FIRST_PID;

  function read(name: string): Unit | undefined {
    const path = [...directories]
      .map((directory) => join(directory, name))
      .find((file) => textOf(file) !== undefined);
    const earlier = known.get(name);
    if (path === undefined) {
      if (earlier === undefined) return undefined;
      earlier.loaded = undefined;
      units.delete(name);
      if (!earlier.wanted) known.delete(name);
      return earlier.wanted ? earlier : undefined;
    }
    const loaded = textOf(path) ?? '';
    const [program = '', ...args] = commandOf(loaded, homedir());
    const shown: TestSystemdUnit = {
      ...{ name, path, program, args, pid: earlier?.shown.pid ?? null },
      get enabled() {
        return linksOf(loaded, path).some(stands);
      },
      get active() {
        return shown.pid !== null || (isTimer(name) && known.get(name)?.wanted === true);
      },
    };
    const unit = {
      ...{ shown, loaded, wanted: earlier?.wanted ?? false },
      lastExit: earlier?.lastExit ?? 0,
    };
    known.set(name, unit);
    units.set(name, shown);
    return unit;
  }

  function reload() {
    const files = [...directories].flatMap((directory) => {
      try {
        return readdirSync(directory).filter((file) => /\.(service|timer)$/.test(file));
      } catch {
        return [];
      }
    });
    for (const name of new Set([...known.keys(), ...files])) read(name);
  }

  function stop(unit: Unit) {
    unit.wanted = false;
    unit.lastExit = 0;
    if (unit.shown.pid === null) return;
    startedFrom.delete(unit.shown.pid);
    unit.shown.pid = null;
    on.stopped(unit.shown);
  }

  function start(unit: Unit) {
    if (unit.shown.pid !== null) return;
    unit.wanted = true;
    if (isTimer(unit.shown.name)) return;
    const from = fileAt(unit.shown.program);
    unit.lastExit = from === undefined ? NO_PROGRAM : 1;
    if (from === undefined) return;
    unit.shown.pid = nextPid++;
    startedFrom.set(unit.shown.pid, from);
    on.started(unit.shown);
  }

  function propertiesOf(name: string): Record<string, string> {
    const unit = known.get(name) ?? read(name);
    if (unit === undefined)
      return {
        ...{ LoadState: 'not-found', FragmentPath: '', DropInPaths: '' },
        ...{ ActiveState: 'inactive', SubState: 'dead', MainPID: '0' },
        ...{ UnitFileState: '', NeedDaemonReload: 'no' },
        ...{ Result: 'success', ExecMainStatus: '0' },
      };
    const { shown, loaded, wanted } = unit;
    const runs = shown.active;
    // One that ended by itself is about to be started again.
    const isBetween = wanted && !runs;
    const isLoaded = loaded !== undefined;
    return {
      LoadState: isLoaded ? 'loaded' : 'not-found',
      FragmentPath: isLoaded ? shown.path : '',
      DropInPaths: '',
      ActiveState: runs ? 'active' : isBetween ? 'activating' : 'inactive',
      SubState: runs
        ? isTimer(name)
          ? 'waiting'
          : 'running'
        : isBetween
          ? 'auto-restart'
          : 'dead',
      MainPID: String(shown.pid ?? 0),
      UnitFileState: !isLoaded
        ? ''
        : shown.enabled
          ? 'enabled'
          : linksOf(loaded, shown.path).length > 0
            ? 'disabled'
            : 'static',
      NeedDaemonReload: isLoaded && textOf(shown.path) !== loaded ? 'yes' : 'no',
      Result: isBetween ? 'exit-code' : 'success',
      ExecMainStatus: isBetween ? String(unit.lastExit) : '0',
    };
  }

  function show(args: readonly string[]): SystemdCommandResult {
    const asked =
      /^--property=(.*)$/m.exec(args.join('\n'))?.[1]?.split(',') ??
      Object.keys(propertiesOf(''));
    const name = args.at(-1) ?? '';
    const all: Record<string, string> = name.startsWith('-')
      ? { Version: '257', UnitPath: [...directories].join(' ') }
      : propertiesOf(name);
    const lines = asked.flatMap((property) => {
      const value = all[property];
      return value === undefined
        ? []
        : [args.includes('--value') ? value : `${property}=${value}`];
    });
    return said(`${lines.join('\n')}\n`);
  }

  function changeOf(verb: string, unit: Unit, isNow: boolean) {
    if (verb === 'enable') {
      for (const link of linksOf(unit.loaded ?? '', unit.shown.path)) {
        mkdirSync(dirname(link), { recursive: true });
        if (!stands(link)) symlinkSync(unit.shown.path, link);
      }
      if (isNow) start(unit);
    } else if (verb === 'disable') {
      for (const link of linksOf(unit.loaded ?? '', unit.shown.path))
        rmSync(link, { force: true });
      if (isNow) stop(unit);
    } else {
      if (verb !== 'start') stop(unit);
      if (verb !== 'stop') start(unit);
    }
  }

  function systemctl(all: readonly string[]): SystemdCommandResult {
    const args = all.filter((arg) => !['--user', '--system', '--'].includes(arg));
    const [verb = ''] = args.filter((arg) => !arg.startsWith('-'));
    if (verb === 'show') return show(args);
    if (verb === 'daemon-reload') {
      reload();
      return said();
    }
    const name = args.at(-1) ?? '';
    const state = propertiesOf(name);
    if (verb === 'is-active')
      return said(`${state.ActiveState}\n`, state.ActiveState === 'active' ? 0 : 3);
    if (verb === 'is-enabled')
      return said(`${state.UnitFileState}\n`, state.UnitFileState === 'disabled' ? 1 : 0);
    if (!['enable', 'disable', 'start', 'restart', 'stop'].includes(verb))
      return refused(`Unknown command verb ${verb}.`, 1);
    const unit = known.get(name);
    if (unit === undefined || (unit.loaded === undefined && verb !== 'stop'))
      return refused(`Failed to ${verb} ${name}: Unit ${name} not found.`, 5);
    changeOf(verb, unit, args.includes('--now'));
    return said();
  }

  return {
    units,
    systemctl,
    /** systemd finds unit files in the directory of `path` from now on. */
    look: (path: string) => void directories.add(dirname(path)),
    runsWhatStands(pid: number, path?: string): boolean {
      const unit = [...known.values()].find(({ shown }) => shown.pid === pid);
      const from = startedFrom.get(pid);
      return from !== undefined && from === fileAt(path ?? unit?.shown.program ?? '');
    },
  };
}
