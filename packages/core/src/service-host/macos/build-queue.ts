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
const WAIT_SECONDS = 2 * 60 * 60;
const PROBE_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
/** What `devkit run` ends with when the command never got its turn. */
const NOT_STARTED_EXIT = 75;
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
 */
export async function runInBuildQueue(input: {
  /** The Swift module that is compiled, by which the queue shows the run. */
  readonly moduleName: string;
  readonly executable: string;
  readonly args: readonly string[];
  readonly timeoutMs: number;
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
  const result = await runNativeCommand({
    executable: queue,
    args: [
      ...['run', '--label', labelOf(input.moduleName), '--kind', 'build'],
      ...['--wait', String(WAIT_SECONDS), '--', '/usr/bin/env', '-i'],
      ...Object.entries(macosCommandEnv(undefined)).map(
        ([name, value]) => `${name}=${value}`,
      ),
      input.executable,
      ...input.args,
    ],
    envPolicy: 'ambient',
    ownerLoss: 'terminate',
    capture: true,
    // The time of the compiler begins only after the wait.
    timeoutMs: WAIT_SECONDS * 1_000 + input.timeoutMs,
    maxOutputBytes: MAX_OUTPUT_BYTES,
  });
  const stderr = decode(result.stderr);
  const refused = NOT_STARTED.exec(stderr)?.[0];
  if (result.exitCode === NOT_STARTED_EXIT && refused !== undefined)
    throw new MacosAppError(
      'BUILD_NOT_STARTED',
      `The compiler got no place in the queue of this machine: ${refused.trim()}`,
    );
  return { exitCode: result.exitCode ?? 1, stdout: decode(result.stdout), stderr };
}
