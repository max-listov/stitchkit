/**
 * A compiler run that waits for its turn on a machine where StitchDevKit shares the processor out
 * between heavy runs. Everywhere else the compiler is started at once.
 */
import { access, constants } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { messageOf } from '../../internal/error-message';
import { runNativeCommand } from '../../process/command';
import { MacosAppError } from './app-error';
import { type MacosCommandResult, macosCommandEnv } from './runner';

/** `0` starts every compiler at once, also where there is a queue. */
export const BUILD_QUEUE_VARIABLE = 'STITCHKIT_NODE_QUEUE';
const DEFAULT_WAIT_MS = 2 * 60 * 60_000;
const PROBE_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_HEARD = 64 * 1024;
const MAX_REASON = 2_000;
/**
 * What the compiler's own shell says first, by which its time and a refusal of the queue are known.
 * It is put together there: a queue may print the command it was given long before it runs it.
 */
const COMPILER = 'stitchkit-compiler';
const STARTED = `${COMPILER}: started`;
const NOT_STARTED = /^.*command not started: .*$/m;

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/**
 * Another program may have the same name, so it has to know the options that are used here. One that
 * is there and does not answer is not taken for no queue: a machine is that slow when the queue
 * matters most.
 */
async function isQueue(path: string, timeoutMs: number): Promise<boolean> {
  const isThere = await access(path, constants.X_OK).then(
    () => true,
    () => false,
  );
  if (!isThere) return false;
  const { exitCode, stdout, stderr } = await runNativeCommand({
    executable: path,
    args: ['run', '--help'],
    envPolicy: 'ambient',
    capture: true,
    timeoutMs,
    maxOutputBytes: MAX_OUTPUT_BYTES,
  }).catch((cause: unknown) => {
    throw new MacosAppError(
      'BUILD_NOT_STARTED',
      `${path} did not say whether it is a queue for heavy runs: ${messageOf(cause)}. ${BUILD_QUEUE_VARIABLE}=0 builds without it.`,
      { cause },
    );
  });
  const help = `${decode(stdout)}\n${decode(stderr)}`;
  return (
    exitCode === 0 &&
    ['devkit run', '--label', '--kind', '--wait'].every((word) => help.includes(word))
  );
}

const directoriesOfPrograms = () => [
  ...(process.env.PATH ?? '').split(':').filter((path) => path.startsWith('/')),
  '/usr/local/bin',
  join(homedir(), '.local', 'bin'),
];

async function findQueue(
  directories: readonly string[],
  probeTimeoutMs: number,
): Promise<string | undefined> {
  if (process.env[BUILD_QUEUE_VARIABLE] === '0') return undefined;
  for (const directory of new Set(directories)) {
    const path = join(directory, 'devkit');
    if (await isQueue(path, probeTimeoutMs)) return path;
  }
  return undefined;
}

/** The queue takes lower-case letters, digits and hyphens; a Swift module has others too. */
const labelOf = (name: string) =>
  `${name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')}-swift`;

/**
 * Runs a compiler in the queue of this machine, or answers `undefined` when there is none. The
 * queue gets the whole environment, by which it sees that the caller already holds a place; the
 * compiler gets the declared one, as without the queue.
 *
 * Only the queue ends the wait. It adds the time of runs that went ahead out of turn, so a deadline
 * of ours over the whole would cut the wait short and look like a compiler that is stuck. The time
 * of the compiler begins when it starts.
 */
export async function runInBuildQueue(input: {
  /** The Swift module that is compiled, by which the queue shows the run. */
  readonly moduleName: string;
  readonly executable: string;
  readonly args: readonly string[];
  /** How long the compiler may work, without the wait. */
  readonly timeoutMs: number;
  /** How long to wait for a place. Default two hours. */
  readonly waitMs?: number;
  /** Where the queue is looked for. */
  readonly directories?: readonly string[];
  /** How long a queue may take to answer that it is one. */
  readonly probeTimeoutMs?: number;
}): Promise<MacosCommandResult | undefined> {
  const queue = await findQueue(
    input.directories ?? directoriesOfPrograms(),
    input.probeTimeoutMs ?? PROBE_TIMEOUT_MS,
  );
  if (queue === undefined) return undefined;
  const waitSeconds = Math.ceil((input.waitMs ?? DEFAULT_WAIT_MS) / 1_000);
  const compiler = new AbortController();
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let heard = '';
  const result = await runNativeCommand({
    executable: queue,
    args: [
      ...['run', '--label', labelOf(input.moduleName), '--kind', 'build'],
      ...['--wait', String(waitSeconds), '--', '/usr/bin/env', '-i'],
      ...Object.entries(macosCommandEnv(undefined)).map(
        ([name, value]) => `${name}=${value}`,
      ),
      ...['/bin/sh', '-c', 'echo "$0: started" >&2; exec "$@"', COMPILER],
      input.executable,
      ...input.args,
    ],
    envPolicy: 'ambient',
    ownerLoss: 'terminate',
    capture: true,
    signal: compiler.signal,
    maxOutputBytes: MAX_OUTPUT_BYTES,
    onOutput(bytes, channel) {
      if (channel !== 'stderr' || deadline !== undefined) return;
      // The words of the queue can come in the same piece, and ours can come in two.
      heard = (heard + decode(bytes)).slice(-MAX_HEARD);
      if (!heard.includes(STARTED)) return;
      deadline = setTimeout(
        () =>
          compiler.abort(
            new MacosAppError(
              'COMMAND_FAILED',
              `The compiler did not finish within ${input.timeoutMs / 1_000} s`,
            ),
          ),
        input.timeoutMs,
      );
    },
  }).finally(() => clearTimeout(deadline));
  const stderr = decode(result.stderr);
  if (deadline === undefined) {
    const why = NOT_STARTED.exec(stderr)?.[0] ?? stderr.trim().slice(-MAX_REASON);
    throw new MacosAppError(
      'BUILD_NOT_STARTED',
      `The compiler got no place in the queue of this machine${why && `: ${why.trim()}`}`,
    );
  }
  return {
    exitCode: result.exitCode ?? 1,
    stdout: decode(result.stdout),
    stderr: stderr.replace(`${STARTED}\n`, ''),
  };
}
