/**
 * A Mac for the tests of a program that installs its own service, on any system: launchd is a table
 * of jobs, a signature is a record, a compiled program is its sources, and time costs nothing. Files
 * are real, so a test says what stands on the disk. What only a real Mac can say — that Apple's
 * tools accept the result — is not claimed here.
 */
import { cpSync, rmSync } from 'node:fs';
import { basename } from 'node:path';
import type { LaunchdHostAdapter } from '../../service-host/launchd-plist';
import { createDefaultLaunchdHostAdapter } from '../../service-host/launchd-plist';
import type { MacosBundleSwapAdapter } from '../../service-host/macos/bundle-swap-adapter';
import type {
  MacosCommandResult,
  MacosCommandRunner,
} from '../../service-host/macos/runner';
import { createLaunchctl, type TestMacJob } from './launchd';
import { createSignatures, type TestMacSignature } from './signatures';
import { runTool, type TestMacProcess } from './tools';

/** Options of {@link createTestMac}. */
export interface TestMacOptions {
  /** The team of the only Developer ID in its keychain. Default: `A1B2C3D4E5`. */
  readonly team?: string;
}

/** A Mac made by {@link createTestMac}. */
export interface TestMac {
  readonly team: string;
  /** Every command but those of launchd: the `runner` of the kit's functions. */
  readonly runner: MacosCommandRunner;
  /** launchd with real definition files: the `adapter` of `createMacosService`. */
  readonly launchd: LaunchdHostAdapter;
  /** Exchanges two apps where the system cannot: the `adapter` of `installMacosApp`. */
  readonly swap: Pick<MacosBundleSwapAdapter, 'swapDirectories'>;
  /** The jobs of launchd by their labels. */
  readonly jobs: Map<string, TestMacJob>;
  /** The job of a Mac that has one at most. */
  readonly job: TestMacJob | undefined;
  /** The program of every start of a job, in order. */
  readonly starts: string[];
  /** Every command in order, the full path of its program first. */
  readonly calls: string[][];
  /** What was changed in launchd, by the verbs of `launchctl`: `bootstrap`, `bootout`, `kickstart`. */
  readonly changes: readonly string[];
  /** What `ps` shows, by process ID. A job adds its process and takes it away. */
  readonly processes: Map<number, TestMacProcess>;
  /** The apps macOS finds by their identifier: paths with identifiers. */
  readonly registered: Map<string, string>;
  /** The process of the app the person works in. */
  front: number | null;
  /** Called when launchd has started a process, for example to let the new build answer. */
  started: ((job: TestMacJob) => void) | undefined;
  /** Called when launchd has ended a process. */
  stopped: ((job: TestMacJob) => void) | undefined;
  /** Asked first about every command, by the name of its program. Without an answer the Mac gives its own. */
  answer:
    | ((
        tool: string,
        args: readonly string[],
      ) => MacosCommandResult | Promise<MacosCommandResult> | undefined)
    | undefined;
  /** Loads a definition that stands there already, as an earlier version left it. */
  load(path: string): Promise<void>;
  /** Signs a file or an app. Another content is not signed any more. */
  sign(
    path: string,
    signature: Pick<TestMacSignature, 'identifier'> & Partial<TestMacSignature>,
  ): void;
}

const DEFAULT_TEAM = 'A1B2C3D4E5';
/** Where `launchctl` loads the services of an account that is logged in. */
const LOGIN_DOMAIN = 'gui/501';

/** The app a program stands in, whose signature is the one of the program too. */
const signedPart = (program: string) =>
  /^(.*\.app)\/Contents\/MacOS\/[^/]+$/.exec(program)?.[1] ?? program;

/** A Mac for the tests of a program that installs its own service, on any system. */
export function createTestMac({ team = DEFAULT_TEAM }: TestMacOptions = {}): TestMac {
  const processes = new Map<number, TestMacProcess>();
  const registered = new Map<string, string>();
  const calls: string[][] = [];
  const starts: string[] = [];
  /** What the program of a job was when it started: macOS finds a process unsigned once its file is another. */
  const startedAs = new Map<number, string | undefined>();
  const signatures = createSignatures(team, (pid) => {
    const { command, signature } = processes.get(pid) ?? {};
    const isReplaced =
      command !== undefined &&
      startedAs.has(pid) &&
      startedAs.get(pid) !== signatures.contentOf(signedPart(command));
    return isReplaced ? undefined : signature;
  });
  const { jobs, launchctl } = createLaunchctl({
    started(job, pid) {
      const signature = signatures.of(signedPart(job.program));
      processes.set(pid, { command: job.program, ...(signature && { signature }) });
      startedAs.set(pid, signatures.contentOf(signedPart(job.program)));
      starts.push(job.program);
      mac.started?.(job);
    },
    ended: (pid) => void processes.delete(pid),
    stopped: (job) => mac.stopped?.(job),
  });
  const state = { team, processes, registered, front: () => mac.front };

  async function run(executable: string, args: readonly string[], stdin?: Uint8Array) {
    calls.push([executable, ...args]);
    const tool = basename(executable);
    const given = await mac.answer?.(tool, args);
    if (given) return given;
    if (tool === 'launchctl') return launchctl(args);
    if (tool === 'codesign') return signatures.codesign(args);
    return runTool(executable, args, state, stdin);
  }
  let clock = 0;
  const mac: TestMac = {
    ...{ team, jobs, starts, calls, processes, registered },
    ...{ front: null, started: undefined, stopped: undefined, answer: undefined },
    runner: {
      runCommand: (executable, args, options) => run(executable, args, options?.stdin),
    },
    launchd: {
      ...createDefaultLaunchdHostAdapter(),
      runCommand: (executable, args, options) => run(executable, args, options?.stdin),
      now: () => clock,
      async sleep(ms) {
        clock += ms;
      },
    },
    swap: {
      async swapDirectories(from, to) {
        const aside = `${to}.aside`;
        cpSync(to, aside, { recursive: true });
        rmSync(to, { recursive: true });
        cpSync(from, to, { recursive: true });
        rmSync(from, { recursive: true });
        cpSync(aside, from, { recursive: true });
        rmSync(aside, { recursive: true });
      },
    },
    get job() {
      return [...jobs.values()][0];
    },
    get changes() {
      return calls.flatMap(([program = '', verb = '']) =>
        basename(program) === 'launchctl' && verb !== 'print' ? [verb] : [],
      );
    },
    async load(path) {
      await run('/bin/launchctl', ['bootstrap', LOGIN_DOMAIN, path]);
    },
    sign: (path, signature) =>
      signatures.sign(path, { team, runtime: true, ...signature }),
  };
  return mac;
}
