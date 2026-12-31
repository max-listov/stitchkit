/**
 * Tells the environment that started an agent what one command did.
 *
 * An agent runs commands in a shell: in a loop, in the background, with the answer sent to a file.
 * From the text of the shell call nobody can tell what was done. So when the environment names a
 * file in `STITCHKIT_STEPS`, the command adds two lines to it, one as it starts and one as it ends.
 * Nobody named a file, or tests run the command: nothing is written. A line that cannot be written costs the line and never
 * the command: its answer, its exit code and its stderr are the same either way.
 */

import { closeSync, constants, fstatSync, openSync, writeSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import type { ErrorCodeMapping } from '../../contract/error-mapping';
import { isStitchErrorCode, STITCH_ERROR_STATUS } from '../../contract/errors';
import type { OperationEffect } from '../../contract/operation-effect';
import type { ToolShownWords } from '../../contract/shown-value';
import {
  assertToolShown,
  type ToolShown,
  type ToolShownView,
} from '../../contract/tool-shown';
import {
  joinedMade,
  mapMadeValues,
  type ToolCallMade,
  withShorterTexts,
} from '../call-made';
import {
  answerView,
  callView,
  shownActionOf,
  shownCall,
  type ToolCallResult,
} from '../call-view';
import {
  applyToolErrorMapping,
  canonicalToolErrorCode,
  type ToolFailure,
  type ToolResult,
  toolErrorFromResult,
  toolErrorMessageFromResult,
} from '../execute-result';
import { cutWord } from '../shown-fill';
import { stepReason } from './step-reason';
import { CLI_STEPS_ENV } from './steps-env';

/** One line is one `write` of at most this many bytes, so lines of parallel commands never mix. */
const LINE_BYTES = 64 * 1024;

type StepState = 'running' | 'succeeded' | 'refused' | 'failed';

/** The call `--wait` asked last, when its operation has a description: the answer is of its kind. */
export interface WaitedCall {
  readonly shown: ToolShown;
  readonly input: object;
  /** What it answered last; a wait that ran out of time has seen the work under way. */
  readonly answer?: { readonly output: unknown } | undefined;
}

/** What `--wait` did after the command had answered. */
export interface CommandWait {
  /** The first answer, before anything was waited for. */
  readonly began?: { readonly output: unknown } | undefined;
  readonly last?: WaitedCall | undefined;
}

/** One command of `createCli` being told about. */
export interface CommandStep {
  start(input: Record<string, unknown>): void;
  /** After the answer is printed: a command that answers and exits with a code did not do it. */
  end(result: ToolResult, exitCode: number, wait?: CommandWait): void;
  /** The command line was refused before anything ran; the reason quotes no value of it. */
  refuse(reason: string): void;
}

interface ToldCommand {
  /** The command as it is typed; the program and its readable name come from the CLI. */
  readonly operation: string;
  readonly shown?: ToolShown | undefined;
  /** Whether it only reads; absent when the command does not say. */
  readonly reads?: boolean | undefined;
}

/** The two lines of one command. */
interface StepLines {
  start(input: object): void;
  /** Only the first end counts. A command that failed can have an answer too. */
  finish(end: StepEnd): void;
}

interface StepEnd {
  readonly state: StepState;
  readonly code: string | null;
  readonly reason?: ToolShownWords | undefined;
  readonly answer?: { readonly output: unknown } | undefined;
  readonly wait?: CommandWait | undefined;
}

const NOT_TOLD: StepLines = { start: () => undefined, finish: () => undefined };

/** Whether the program refused by its rules, or something broke. */
function failureState(result: ToolFailure): StepState {
  const code = canonicalToolErrorCode(result);
  // The work was accepted, and broke while the command waited for it.
  if (code === 'WAIT_FAILED') return 'failed';
  if (isStitchErrorCode(code)) {
    const status = STITCH_ERROR_STATUS[code];
    // A deadline and a cancelled call are no rule of the program.
    return status < 500 && status !== 408 && status !== 499 ? 'refused' : 'failed';
  }
  const { status } = toolErrorFromResult(result);
  // The status of a remote program does not cross; its own code and "do not retry" do.
  return status < 500 || (status === 502 && result.retryable === false)
    ? 'refused'
    : 'failed';
}

/** What a line can say less of when it is too long. */
interface StepRest {
  readonly result?: ToolCallResult | undefined;
  readonly made?: readonly ToolCallMade[] | undefined;
}

/**
 * One line, within its size. A list gives up its last rows first, then the long texts their ends, then the
 * result goes, and the last works at the end: `madeMore` says how many are not here.
 */
function lineOf(
  record: Record<string, unknown>,
  rest: StepRest = {},
): Buffer | undefined {
  const { result, made } = rest;
  const line = Buffer.from(
    `${JSON.stringify({ ...record, ...(result && { result }), ...(made && { made }) })}\n`,
  );
  if (line.length <= LINE_BYTES) return line;
  if (result?.kind === 'list' && result.items.length > 1) {
    const items = result.items.slice(0, Math.floor(result.items.length / 2));
    return lineOf(record, { made, result: { ...result, items } });
  }
  const shorter = made && withShorterTexts(made);
  if (shorter) return lineOf(record, { result, made: shorter });
  if (result) return lineOf(record, { made });
  if (made === undefined) return undefined;
  const kept = made.slice(0, Math.floor(made.length / 2));
  const { madeMore } = record;
  const more = (typeof madeMore === 'number' ? madeMore : 0) + made.length - kept.length;
  return lineOf({ ...record, madeMore: more }, kept.length === 0 ? {} : { made: kept });
}

/** The files by their whole paths: the reader does not know where the command ran. */
function placed(made: readonly ToolCallMade[], directory: string): ToolCallMade[] {
  return mapMadeValues(made, (value) =>
    value.type !== 'file'
      ? value
      : {
          ...value,
          value: value.value.map((file) =>
            // `~` is left to whoever wrote it: a shell has put the home in its place already.
            file.path === undefined || file.path.startsWith('~')
              ? file
              : { ...file, path: resolve(directory, file.path) },
          ),
        },
  );
}

/** Adds one line to a regular file, never through a link and never waiting for a reader. */
function append(path: string, line: Buffer): void {
  const file = openSync(
    path,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_APPEND |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
    0o600,
  );
  try {
    if (fstatSync(file).isFile()) writeSync(file, line);
  } finally {
    closeSync(file);
  }
}

/** The lines of one command, or ones nobody reads when the environment named no file. */
function stepLines(
  program: CliStepOptions['program'],
  { operation, shown: declared, reads }: ToldCommand,
): StepLines {
  // Not `process.env.NODE_ENV`: a bundler puts the value of the build in its place.
  const { env } = process;
  const path = env[CLI_STEPS_ENV];
  if (path === undefined || !isAbsolute(path)) return NOT_TOLD;
  // An agent ran the tests, and the commands in them are not what it did.
  if (env.NODE_ENV === 'test') return NOT_TOLD;
  const id = crypto.randomUUID();
  let input: object = {};
  let shown: ToolShownView | undefined;
  let startedAt: number | undefined;
  let ended = false;
  let directory = '/';
  const tell = (write: () => Buffer | undefined): void => {
    try {
      const line = write();
      if (line !== undefined) append(path, line);
    } catch {
      // The file is gone, the disk is full, a value would not be read: the command goes on.
    }
  };
  const start: StepLines['start'] = (given) => {
    input = given;
    startedAt = performance.now();
    process.once('exit', leave);
    tell(() => {
      directory = process.cwd();
      shown = shownCall(declared, input);
      return lineOf({
        id,
        at: new Date().toISOString(),
        state: 'running',
        program: program.name,
        title: program.title ?? program.name,
        operation: cutWord(operation),
        ...callView(shown, reads, input),
        pid: process.pid,
        parent: process.ppid,
      });
    });
  };
  const finish: StepLines['finish'] = ({ state, code, reason, answer, wait }) => {
    if (ended) return;
    ended = true;
    if (startedAt === undefined) start(input);
    const durationMs = Math.round(performance.now() - (startedAt ?? 0));
    process.removeListener('exit', leave);
    tell(() => {
      const last = wait?.last;
      const view = last
        ? answerView(shownCall(last.shown, last.input), last.input, last.answer)
        : answerView(shown, input, answer);
      // What was asked is in the first answer, and the end of the work in the last one.
      const began = wait?.began && answerView(shown, input, wait.began).made;
      const { result, made: ending, ...said } = view;
      const made = joinedMade(began, ending);
      const why = stepReason(reason, last ? [input, last.input] : [input], [
        said,
        made,
        shownActionOf(declared, input),
        last && shownActionOf(last.shown, last.input),
      ]);
      const line = { id, at: new Date().toISOString(), state, code, durationMs, ...said };
      const rest = { result, made: made && placed(made, directory) };
      return (
        (why !== undefined && lineOf({ ...line, reason: why }, rest)) ||
        lineOf(line, rest)
      );
    });
  };
  // A command that ends the process itself says only its exit code.
  const leave = (code: number): void =>
    finish({ state: code === 0 ? 'succeeded' : 'failed', code: null });
  return { start, finish };
}

/** What the command prints as its error: the text after the code was renamed or the error hidden. */
function printedReason(
  result: ToolFailure,
  errors: ErrorCodeMapping | undefined,
): string | undefined {
  const printed = applyToolErrorMapping(result, errors);
  const text = toolErrorMessageFromResult(printed);
  // An error without a text gives its code in place of one.
  return text === printed.code ? undefined : text;
}

/** The step of a command that `createCli` runs. */
export function openCliStep(
  program: CliStepOptions['program'] & {
    readonly errors?: ErrorCodeMapping | undefined;
  },
  command: ToldCommand & {
    /** Whether it is something an agent did: not under `--dry-run`, and not when it keeps a server. */
    readonly isAct: boolean;
  },
): CommandStep {
  const { start, finish } = command.isAct ? stepLines(program, command) : NOT_TOLD;
  return {
    start,
    end: (result, exitCode, wait) =>
      result.ok
        ? finish({
            state: exitCode === 0 ? 'succeeded' : 'failed',
            code: null,
            answer: { output: result.data },
            wait,
          })
        : finish({
            state: failureState(result),
            code: result.code,
            reason: printedReason(result, program.errors),
            wait,
          }),
    refuse: (reason) => finish({ state: 'refused', code: 'BAD_REQUEST', reason }),
  };
}

export interface CliStepOptions {
  readonly program: {
    readonly name: string;
    /** Its name for a person. */
    readonly title?: string | undefined;
  };
  /** The command as it is typed, without its arguments: `orders cancel`. */
  readonly operation: string;
  /** What a person may see of the call; without it nothing of the arguments or of the answer. */
  readonly shown?: ToolShown;
  /** What `{input.…}` of `shown` reads. */
  readonly input?: object;
  /** Whether the command only reads. */
  readonly effect?: OperationEffect;
  /** With them a hole of `shown` that leads to nothing is an error, and not a value that is absent. */
  readonly schemas?: { readonly input?: z.ZodType; readonly output?: z.ZodType };
}

/** How a command did not do what it was asked. */
export interface CliStepFailure {
  /** The error code. */
  readonly code?: string;
  /**
   * Why, in one line for a person: what the command prints as its error, in one wording or one per
   * language. It is left out when it quotes an argument that `shown` does not show.
   */
  readonly reason?: ToolShownWords;
  /** What it answered all the same, for `{output.…}` of `shown`. */
  readonly output?: unknown;
}

/**
 * A step that has begun. The first of these three ends it, and the end of the process otherwise.
 * Call it when the exit code is known. `{output.…}` of `shown` reads the answer.
 */
export interface CliStep {
  /** The command did what it was asked, and the program exits with 0. */
  succeed(output?: unknown): void;
  /** A rule of the program said no, or it does not take the command line. */
  refuse(failure?: CliStepFailure): void;
  /** It broke, or its time ran out. */
  fail(failure?: CliStepFailure): void;
}

const failed = (
  state: StepState,
  { code, reason, output }: CliStepFailure = {},
): StepEnd => ({
  state,
  code: code ?? null,
  reason,
  answer: output === undefined ? undefined : { output },
});

/**
 * Tells what one command did, for a program that reads its command line itself. A command of
 * `createCli` is told without it.
 */
export function startCliStep(options: CliStepOptions): CliStep {
  const { program, operation, shown, input = {}, effect, schemas } = options;
  // Checked whoever listens, so a wrong description is found before an agent runs the program.
  assertToolShown(`CLI step "${operation}"`, shown, {
    input: [schemas?.input ?? z.unknown()],
    output: schemas?.output ?? z.unknown(),
  });
  const { start, finish } = stepLines(program, {
    operation,
    shown,
    reads: effect && effect === 'read',
  });
  start(input);
  return {
    succeed: (output) => finish({ state: 'succeeded', code: null, answer: { output } }),
    refuse: (failure) => finish(failed('refused', failure)),
    fail: (failure) => finish(failed('failed', failure)),
  };
}
