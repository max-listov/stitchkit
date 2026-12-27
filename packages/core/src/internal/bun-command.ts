/**
 * The Bun global for what a Node project imports too: a bounded command started through `Bun.spawn`
 * when the host is Bun, and nothing when it is not, and the files a compiled program carries. No
 * exported type here names Bun: the declarations of a Node project cannot resolve it. What needs
 * such a type is in `bun-compile.ts`, which no published declaration reaches.
 */

/** A command that was started: its stdout once it has ended well, and a way to end it. */
export interface LaunchedCommand {
  readonly stdout: Promise<string>;
  stop(): void;
}

/** Starts a command. The tests replace it with a child whose end is never reported. */
export type CommandLauncher = (
  file: string,
  args: readonly string[],
  maxBuffer: number,
) => LaunchedCommand;

/**
 * Under Bun the command goes through `Bun.spawn`: Bun's `node:child_process` can lose a child's
 * end under host load inside `bun test`, and `execFile` then calls back neither with the output
 * nor with its own timeout. `Bun.spawn` observes the same end reliably.
 */
const spawnWithBun: CommandLauncher = (file, args, maxBuffer) => {
  const child = Bun.spawn([file, ...args], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'ignore',
  });
  const read = async (): Promise<string> => {
    const decoder = new TextDecoder();
    let text = '';
    let bytes = 0;
    for await (const chunk of child.stdout) {
      bytes += chunk.byteLength;
      if (bytes > maxBuffer) {
        child.kill('SIGKILL');
        throw new Error(`${file} wrote more than ${maxBuffer} bytes`);
      }
      text += decoder.decode(chunk, { stream: true });
    }
    text += decoder.decode();
    const exitCode = await child.exited;
    if (exitCode !== 0) throw new Error(`${file} ended with ${exitCode}`);
    return text;
  };
  return { stdout: read(), stop: () => child.kill('SIGKILL') };
};

/** The Bun launcher, or `undefined` off Bun, where `node:child_process` reports a child's end. */
export const launchWithBun: CommandLauncher | undefined =
  typeof Bun === 'undefined' ? undefined : spawnWithBun;

/**
 * Runs a command to its end for a caller that cannot wait, and returns its stdout. The deadline is
 * the child's own kill timer, so the call ends within it; a timeout, an overflow and an exit other
 * than `0` throw.
 */
export type SyncCommandRunner = (
  file: string,
  args: readonly string[],
  limits: { readonly timeout: number; readonly maxBuffer: number },
) => string;

const spawnSyncWithBun: SyncCommandRunner = (file, args, { timeout, maxBuffer }) => {
  const result = Bun.spawnSync([file, ...args], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'ignore',
    timeout,
    maxBuffer,
  });
  if (result.exitedDueToTimeout)
    throw new Error(`${file} did not answer within ${timeout} ms`);
  if (result.exitedDueToMaxBuffer)
    throw new Error(`${file} wrote more than ${maxBuffer} bytes`);
  if (result.exitCode !== 0)
    throw new Error(`${file} ended with ${String(result.exitCode)}`);
  return result.stdout.toString('utf8');
};

/** The synchronous Bun runner, or `undefined` off Bun. */
export const runWithBunSync: SyncCommandRunner | undefined =
  typeof Bun === 'undefined' ? undefined : spawnSyncWithBun;

/**
 * A file that a compiled program carries, by the name `files` of `buildBunProgram` gave it.
 * `undefined` when there is none, as in a checkout and off Bun.
 */
export const embeddedFile = (name: string): Blob | undefined =>
  typeof Bun === 'undefined'
    ? undefined
    : Bun.embeddedFiles.find((file) => 'name' in file && file.name === name);
