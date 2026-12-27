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
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { isStitchErrorCode, STITCH_ERROR_STATUS } from '../../contract/errors';
import type { OperationEffect } from '../../contract/operation-effect';
import {
  assertToolShown,
  type ToolShown,
  type ToolShownView,
} from '../../contract/tool-shown';
import {
  answerView,
  callView,
  cutWord,
  shownCall,
  type ToolCallResult,
} from '../call-view';
import {
  canonicalToolErrorCode,
  type ToolFailure,
  type ToolResult,
  toolErrorFromResult,
} from '../execute-result';
import { CLI_STEPS_ENV } from './steps-env';

/** One line is one `write` of at most this many bytes, so lines of parallel commands never mix. */
const LINE_BYTES = 8 * 1024;

type StepState = 'running' | 'succeeded' | 'refused' | 'failed';

/** The call `--wait` asked last, when its operation has a description: the answer is of its kind. */
export interface WaitedCall {
  readonly shown: ToolShown;
  readonly input: object;
  /** What it answered last; a wait that ran out of time has seen the work under way. */
  readonly answer?: { readonly output: unknown };
}

/** One command of `createCli` being told about. */
export interface CommandStep {
  start(input: Record<string, unknown>): void;
  /** After the answer is printed: a command that answers and exits with a code did not do it. */
  end(result: ToolResult, exitCode: number, waited?: WaitedCall): void;
  /** The command line was refused before anything ran. */
  refuse(): void;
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
  finish(
    state: StepState,
    code: string | null,
    answer?: { readonly output: unknown },
    waited?: WaitedCall,
  ): void;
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

/** One line, within its size: a list gives up its last rows first, then the result goes. */
function lineOf(
  record: Record<string, unknown>,
  result?: ToolCallResult,
): Buffer | undefined {
  const line = Buffer.from(
    `${JSON.stringify({ ...record, ...(result && { result }) })}\n`,
  );
  if (line.length <= LINE_BYTES) return line;
  if (result === undefined) return undefined;
  if (result.kind === 'list' && result.items.length > 1)
    return lineOf(record, {
      ...result,
      items: result.items.slice(0, Math.floor(result.items.length / 2)),
    });
  return lineOf(record);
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
  const finish: StepLines['finish'] = (state, code, answer, waited) => {
    if (ended) return;
    ended = true;
    if (startedAt === undefined) start(input);
    const durationMs = Math.round(performance.now() - (startedAt ?? 0));
    process.removeListener('exit', leave);
    tell(() => {
      const { result, ...said } = waited
        ? answerView(shownCall(waited.shown, waited.input), waited.input, waited.answer)
        : answerView(shown, input, answer);
      return lineOf(
        { id, at: new Date().toISOString(), state, code, durationMs, ...said },
        result,
      );
    });
  };
  // A command that ends the process itself says only its exit code.
  const leave = (code: number): void => finish(code === 0 ? 'succeeded' : 'failed', null);
  return { start, finish };
}

/** The step of a command that `createCli` runs. */
export function openCliStep(
  program: CliStepOptions['program'],
  command: ToldCommand & {
    /** Whether it is something an agent did: not under `--dry-run`, and not when it keeps a server. */
    readonly isAct: boolean;
  },
): CommandStep {
  const { start, finish } = command.isAct ? stepLines(program, command) : NOT_TOLD;
  return {
    start,
    end: (result, exitCode, waited) =>
      result.ok
        ? finish(
            exitCode === 0 ? 'succeeded' : 'failed',
            null,
            { output: result.data },
            waited,
          )
        : finish(failureState(result), result.code, undefined, waited),
    refuse: () => finish('refused', 'BAD_REQUEST'),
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

/**
 * A step that has begun. The first of these three ends it, and the end of the process otherwise.
 * Call it when the exit code is known. `{output.…}` of `shown` reads the answer, and a command that
 * did not do what it was asked can have one too.
 */
export interface CliStep {
  /** The command did what it was asked, and the program exits with 0. */
  succeed(output?: unknown): void;
  /** A rule of the program said no, or it does not take the command line. */
  refuse(code?: string, output?: unknown): void;
  /** It broke, or its time ran out. */
  fail(code?: string, output?: unknown): void;
}

const answered = (output: unknown) => (output === undefined ? undefined : { output });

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
    succeed: (output) => finish('succeeded', null, { output }),
    refuse: (code, output) => finish('refused', code ?? null, answered(output)),
    fail: (code, output) => finish('failed', code ?? null, answered(output)),
  };
}
