/** `launchctl` as a table of jobs over real definition files. It starts nothing. */
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { MacosCommandResult } from '../../service-host/macos/runner';
import { parsePlist } from './plist';
import { answer } from './signatures';

/** A job of launchd. Set `pid` to `null` for one whose process has ended.
 * One with a schedule has no process until `launchctl kickstart` starts it. */
export interface TestMacJob {
  readonly label: string;
  /** The domain it was loaded into: `system`, `gui/501`. */
  readonly domain: string;
  /** What launchd starts, and what it hands to it. */
  readonly program: string;
  readonly args: readonly string[];
  /** The file that describes it. */
  readonly path: string;
  pid: number | null;
}

const DefinitionSchema = z.object({
  Label: z.string().optional(),
  ProgramArguments: z.array(z.string()).min(1),
  RunAtLoad: z.boolean().optional(),
  StartInterval: z.number().optional(),
});
/** What launchctl answers about a job that is not there. */
const NOT_FOUND = 113;
// Above every number a system gives out: the code under test sends real signals to processes.
const FIRST_PID = 9_000_000;

export interface LaunchdEvents {
  readonly started: (job: TestMacJob, pid: number) => void;
  /** A process has ended, by launchd or by itself. */
  readonly ended: (pid: number) => void;
  /** launchd has ended the process of a job. */
  readonly stopped: (job: TestMacJob) => void;
}

export function createLaunchctl({ started, ended, stopped }: LaunchdEvents) {
  const jobs = new Map<string, TestMacJob>();
  let last = FIRST_PID;

  const stop = (job: TestMacJob) => {
    if (job.pid === null) return;
    job.pid = null;
    stopped(job);
  };
  function start(domain: string, path: string, isAsked: boolean): void {
    const {
      Label: label = path,
      ProgramArguments,
      RunAtLoad,
      StartInterval,
    } = DefinitionSchema.parse(parsePlist(readFileSync(path, 'utf8')));
    const earlier = jobs.get(label);
    if (earlier) stop(earlier);
    const [program = '', ...args] = ProgramArguments;
    // One with a schedule waits for its time.
    const runs = isAsked || StartInterval === undefined || RunAtLoad === true;
    if (runs) last += 1;
    let current: number | null = runs ? last : null;
    const job: TestMacJob = {
      ...{ label, domain, program, args, path },
      get pid() {
        return current;
      },
      set pid(value) {
        if (current !== null && value !== current) ended(current);
        current = value;
      },
    };
    jobs.set(label, job);
    if (runs) started(job, last);
  }
  const shown = (target: string, { path, pid, program, args }: TestMacJob) =>
    [
      `${target} = {`,
      `\tpath = ${path}`,
      `\tstate = ${pid === null ? 'waiting' : 'running'}`,
      `\tprogram = ${program}`,
      '\targuments = {',
      ...[program, ...args].map((each) => `\t\t${each}`),
      '\t}',
      ...(pid === null ? [] : [`\tpid = ${pid}`]),
      '\tlast exit code = (never exited)',
      '}',
    ].join('\n');

  function launchctl(args: readonly string[]): MacosCommandResult {
    const [verb, ...rest] = args;
    const [target = '', path = ''] = rest.filter((arg) => !arg.startsWith('-'));
    // `system/<label>`, but `gui/<uid>/<label>`.
    const parts = target.split('/');
    const named = parts[0] === 'system' ? parts[1] : parts[2];
    if (verb === 'bootstrap') {
      start(target, path, false);
      return answer();
    }
    const label = named ?? [...jobs.values()].find((job) => job.path === path)?.label;
    // The domain itself, which a logged-in account has.
    if (label === undefined) return answer();
    const job = jobs.get(label);
    // One table for all domains: a test loads a job for an account that is not the one it runs under.
    if (!job) return answer('', 'Could not find service', NOT_FOUND);
    if (verb === 'bootout') {
      stop(job);
      jobs.delete(label);
      return answer();
    }
    if (verb === 'kickstart') {
      if (args.includes('-k') || job.pid === null) start(job.domain, job.path, true);
      return answer();
    }
    return verb === 'print' ? answer(shown(target, job)) : answer();
  }
  return { jobs, launchctl };
}
