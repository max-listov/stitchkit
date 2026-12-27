/**
 * A systemd for the tests of a program that installs its own service, on any system. Unit files, the
 * links of `systemctl enable` and the program are real files in a folder of the test. Nothing starts,
 * and waiting costs no time. Whether the program works as a service is for a real systemd to say.
 */
import { basename } from 'node:path';
import type {
  SystemdCommandResult,
  SystemdHostAdapter,
} from '../../service-host/systemd-inspect';
import { createDefaultSystemdHostAdapter } from '../../service-host/systemd-inspect';
import { createUnits, type TestSystemdUnit } from './units';

/** A systemd made by {@link createTestSystemd}. */
export interface TestSystemd {
  /** The `adapter` of `createSystemdService` and of the functions for one unit. */
  readonly adapter: SystemdHostAdapter;
  /** The units it has read, by their names. */
  readonly units: ReadonlyMap<string, TestSystemdUnit>;
  /** The unit of a machine that has one at most. */
  readonly unit: TestSystemdUnit | undefined;
  /** The program of every start, in order. */
  readonly starts: string[];
  /** Every command in order, the full path of its program first. */
  readonly calls: string[][];
  /** What was changed, by the verbs of `systemctl`: `daemon-reload`, `enable`, `restart`, `stop`. */
  readonly changes: readonly string[];
  /** Whether the services of the account start with the machine. An installation asks for it. */
  lingers: boolean;
  /** Called when a process has started, for example to let the new build answer. */
  started: ((unit: TestSystemdUnit) => void) | undefined;
  /** Called when systemd has ended a process. */
  stopped: ((unit: TestSystemdUnit) => void) | undefined;
  /** Asked first about every command, by the name of its program. Without an answer it gives its own. */
  answer:
    | ((
        tool: string,
        args: readonly string[],
      ) => SystemdCommandResult | Promise<SystemdCommandResult> | undefined)
    | undefined;
  /** Reads a unit file that stands there already and starts it, as an earlier version left it. */
  load(path: string): Promise<void>;
}

const QUESTIONS = ['show', 'is-active', 'is-enabled'];

/** A systemd for the tests of a program that installs its own service, on any system. */
export function createTestSystemd(): TestSystemd {
  const calls: string[][] = [];
  const starts: string[] = [];
  const { look, runsWhatStands, systemctl, units } = createUnits({
    started(unit) {
      starts.push(unit.program);
      systemd.started?.(unit);
    },
    stopped: (unit) => systemd.stopped?.(unit),
  });
  const real = createDefaultSystemdHostAdapter();
  let clock = 0;

  async function run(executable: string, args: readonly string[]) {
    calls.push([executable, ...args]);
    const tool = basename(executable);
    const given = await systemd.answer?.(tool, args);
    if (given) return given;
    if (tool === 'systemctl') return systemctl(args);
    if (tool === 'loginctl' && args.includes('enable-linger')) {
      systemd.lingers = true;
      return { exitCode: 0, stdout: '', stderr: '' };
    }
    return { exitCode: 127, stdout: '', stderr: `${executable}: not on this machine` };
  }

  const systemd: TestSystemd = {
    ...{ units, starts, calls, lingers: false },
    ...{ started: undefined, stopped: undefined, answer: undefined },
    adapter: {
      ...real,
      runCommand: run,
      async writeFileAtomic(path, content, options) {
        if (/\.(service|timer)$/.test(path)) look(path);
        await real.writeFileAtomic(path, content, options);
      },
      async inspectPath(path) {
        if (path === '/run/systemd/system') return { kind: 'other' };
        if (path.startsWith('/var/lib/systemd/linger/'))
          return systemd.lingers ? { kind: 'file', mode: 0o644 } : { kind: 'missing' };
        return real.inspectPath(path);
      },
      runsWhatStands: async (pid, path) => runsWhatStands(pid, path),
      now: () => clock,
      async sleep(ms) {
        clock += ms;
      },
    },
    get unit() {
      return [...units.values()][0];
    },
    get changes() {
      return calls.flatMap(([program = '', ...args]) => {
        const verb = args.find((arg) => !arg.startsWith('-')) ?? '';
        return basename(program) === 'systemctl' && !QUESTIONS.includes(verb)
          ? [verb]
          : [];
      });
    },
    async load(path) {
      look(path);
      for (const args of [['daemon-reload'], ['enable', '--now', '--', basename(path)]])
        await run('/usr/bin/systemctl', args);
    },
  };
  return systemd;
}
