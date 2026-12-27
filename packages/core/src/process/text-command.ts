/** A finite command whose answer is text: what almost every command of an application is. */
import { runNativeCommand } from './command';
import {
  NativeCommandError,
  type NativeCommandOptions,
  type NativeCommandResult,
} from './contract';

/** Enough for the answer of a tool; a command that says more is told its own `maxOutputBytes`. */
const DEFAULT_TEXT_BYTES = 1024 * 1024;
/** The end is where a command says why it failed. */
const LAST_WORDS = 2_000;

/** What a command said, as UTF-8 text, and how it ended. */
export interface TextCommandResult
  extends Pick<NativeCommandResult, 'exitCode' | 'signal'> {
  readonly stdout: string;
  readonly stderr: string;
}

/** Options of {@link runTextCommand}: those of `runNativeCommand`, for a command that is captured. */
export interface TextCommandOptions
  extends Omit<
    NativeCommandOptions,
    'args' | 'capture' | 'stdin' | 'stdio' | 'maxOutputBytes'
  > {
  readonly args?: readonly string[];
  /** Text for its input, which is then closed. */
  readonly stdin?: string | NativeCommandOptions['stdin'];
  /** The most it may say, on both channels together. Default: 1 MiB. */
  readonly maxOutputBytes?: number;
  /**
   * The exit codes that are an answer. Every other end is a {@link TextCommandError}. Default: `[0]`. `'any'` leaves the
   * decision to the caller.
   */
  readonly exitCodes?: readonly number[] | 'any';
}

const lastWordsOf = ({ stdout, stderr }: Pick<TextCommandResult, 'stdout' | 'stderr'>) =>
  (stderr.trim() || stdout.trim()).slice(-LAST_WORDS);

/** A command that ran and ended otherwise than it should. Its `message` has the last words of the command. */
export class TextCommandError extends Error {
  readonly code = 'COMMAND_FAILED';

  constructor(
    readonly executable: string,
    /** All that it said, for a caller that reads its refusal. */
    readonly result: TextCommandResult,
  ) {
    const { exitCode, signal } = result;
    const how = signal === null ? `with code ${exitCode}` : `by ${signal}`;
    const words = lastWordsOf(result);
    super(`${executable} ended ${how}${words && `: ${words}`}`);
    this.name = 'TextCommandError';
  }
}

/**
 * A command that was stopped by its time or by the size of its output: a `NativeCommandError` with `COMMAND_LIMIT` that
 * also has what the command said until then. Its `message` has the last words.
 */
export class TextCommandLimitError extends NativeCommandError {
  constructor(
    readonly executable: string,
    /** All that it said before it was stopped. */
    readonly result: Pick<TextCommandResult, 'stdout' | 'stderr'>,
    limit: NativeCommandError,
  ) {
    const words = lastWordsOf(result);
    super('COMMAND_LIMIT', `${executable}: ${limit.message}${words && `: ${words}`}`, {
      cause: limit,
      ...(limit.reason !== undefined && { reason: limit.reason }),
    });
    this.name = 'TextCommandLimitError';
  }
}

/**
 * Runs one finite command as `runNativeCommand` does, and answers what it said as text. A command that ends with another
 * code than `exitCodes` is refused with its own last words, and so is one that is stopped by its time.
 */
export async function runTextCommand({
  args = [],
  stdin,
  maxOutputBytes = DEFAULT_TEXT_BYTES,
  exitCodes = [0],
  ...options
}: TextCommandOptions): Promise<TextCommandResult> {
  const heard: Record<'stdout' | 'stderr', Uint8Array[]> = { stdout: [], stderr: [] };
  const said = () => ({
    stdout: new TextDecoder().decode(Buffer.concat(heard.stdout)),
    stderr: new TextDecoder().decode(Buffer.concat(heard.stderr)),
  });
  const { exitCode, signal } = await runNativeCommand({
    ...options,
    ...{ args: [...args], maxOutputBytes },
    onOutput(chunk, channel, lifetime) {
      heard[channel].push(new Uint8Array(chunk));
      return options.onOutput?.(chunk, channel, lifetime);
    },
    ...(stdin !== undefined && {
      stdin: typeof stdin === 'string' ? new TextEncoder().encode(stdin) : stdin,
    }),
  }).catch((error: unknown) => {
    if (error instanceof NativeCommandError && error.code === 'COMMAND_LIMIT')
      throw new TextCommandLimitError(options.executable, said(), error);
    throw error;
  });
  const result = { exitCode, signal, ...said() };
  if (exitCodes === 'any' || (exitCode !== null && exitCodes.includes(exitCode)))
    return result;
  throw new TextCommandError(options.executable, result);
}
