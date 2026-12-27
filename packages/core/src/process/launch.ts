import { Readable, type Writable } from 'node:stream';
import { errnoOf } from '../internal/errno';
import { assertPositiveSafeInteger } from '../internal/positive-integer';
import type { OwnedChild } from './bun-child';
import { commandWithRights } from './command-rights';
import { NativeCommandError, type ParsedNativeCommandOptions } from './contract';
import { commandEnv } from './own-rights-args';
import { spawnInheritedCommand, spawnOwnedCommand } from './owned-child';
import { awaitCommandStart } from './owner-loss-control';
import { ownerLossGuardEntry } from './owner-loss-guard';
import { resolveOwnerLossGuardInvocation } from './owner-loss-protocol';
import { createCommandTransport, type NativeCommandTransport } from './transport';

/** A structural host launcher may supply pipes without importing Node ambient types. */
export interface NativeCommandLaunchedProcess {
  readonly pid?: number;
  readonly exitCode: number | null;
  readonly signalCode: string | null;
  readonly stdout: NativeCommandLaunchedOutput;
  readonly stderr: NativeCommandLaunchedOutput;
  kill(signal: 'SIGKILL'): boolean;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(
    event: 'exit' | 'close',
    listener: (code: number | null, signal: string | null) => void,
  ): unknown;
}

export interface NativeCommandLaunchedOutput {
  readonly destroyed: boolean;
  on(event: 'data', listener: (chunk: Uint8Array) => void): unknown;
  destroy(): unknown;
}

/** Internal transport selection; application policy never enters the public command contract. */
export interface NativeCommandLaunchDriver {
  launch?: () => NativeCommandLaunchedProcess;
  maxBufferedBytes?: number;
  group?: boolean;
  force?: boolean;
  cleanupTimeoutMs?: number;
  timeoutMs?: number;
  closeTimeoutMs?: number;
  cwdDescriptor?: number;
}

/** Driver overrides retain the same finite, safe-integer budget admission. */
export function nativeCommandBudgets(
  options: ParsedNativeCommandOptions,
  driver: NativeCommandLaunchDriver | undefined,
) {
  const cleanupTimeoutMs = driver?.cleanupTimeoutMs ?? options.cleanupTimeoutMs;
  const timeoutMs = driver?.timeoutMs ?? options.timeoutMs;
  const budgets: Array<[string, number | undefined]> = [
    ['cleanup', cleanupTimeoutMs],
    ['execution', timeoutMs],
    ['close', driver?.closeTimeoutMs],
  ];
  for (const [name, value] of budgets)
    assertPositiveSafeInteger(`Command ${name} deadline`, value, RangeError);
  return { cleanupTimeoutMs, timeoutMs };
}

interface NativeCommandOwner {
  result: Promise<unknown>;
  stop(): Promise<void>;
  terminate(): Promise<void>;
}
const owners = new WeakMap<object, NativeCommandOwner>();

/** A launcher and its admission owner share the execution owner's shutdown barrier. */
export function registerNativeCommandOwner(
  child: object,
  owner: NativeCommandOwner,
): void {
  owners.set(child, owner);
}

export function nativeCommandOwner(child: object): NativeCommandOwner | undefined {
  return owners.get(child);
}

/** Node streams retain their native backpressure; structural emitters have a finite queue. */
function outputStream(
  source: NativeCommandLaunchedOutput,
  closed: Promise<unknown>,
  maxBufferedBytes: number,
): { bytes: AsyncIterable<Uint8Array>; destroy(): void } {
  if (source instanceof Readable)
    return {
      bytes: source,
      destroy() {
        source.destroy();
      },
    };
  const queue: Uint8Array[] = [];
  let buffered = 0;
  let ended = false;
  let failure: Error | undefined;
  let wake = Promise.withResolvers<void>();
  const notify = () => {
    wake.resolve();
    wake = Promise.withResolvers<void>();
  };
  source.on('data', (chunk) => {
    if (ended || failure) return;
    if (!(chunk instanceof Uint8Array)) {
      failure = new TypeError('Expected binary command output');
      notify();
      return;
    }
    if (chunk.byteLength === 0) return;
    const available = maxBufferedBytes - buffered;
    if (available > 0) {
      const kept = new Uint8Array(chunk.subarray(0, available));
      queue.push(kept);
      buffered += kept.byteLength;
    }
    if (chunk.byteLength > available)
      failure = new NativeCommandError(
        'COMMAND_LIMIT',
        'Command output budget exceeded',
        {
          reason: 'output-budget',
        },
      );
    notify();
  });
  void closed.then(() => {
    ended = true;
    notify();
  });
  return {
    bytes: {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          const chunk = queue.shift();
          if (chunk) {
            buffered -= chunk.byteLength;
            yield chunk;
          } else if (failure) throw failure;
          else if (ended) return;
          else await wake.promise;
        }
      },
    },
    destroy() {
      ended = true;
      queue.length = 0;
      buffered = 0;
      notify();
      source.destroy();
    },
  };
}

/**
 * Write a stream into the child's stdin as it yields, waiting for the pipe
 * to drain, and close stdin when the stream ends. A stream past `max` bytes,
 * or one that fails, ends the input with a failure; a child that closed its
 * stdin ends it quietly, as a closed pipe does for a buffer.
 */
async function pumpStdin(
  source: ReadableStream<Uint8Array>,
  stdin: Writable,
  max: number,
  onFailure: (error: Error) => void,
  signal?: AbortSignal,
): Promise<void> {
  let reader: ReturnType<typeof source.getReader> | undefined;
  let readPending = false;
  let endedNaturally = false;
  let written = 0;
  let stopListener: (() => void) | undefined;
  let closeListener: (() => void) | undefined;
  const closed = new Promise<'closed'>((resolve) => {
    if (stdin.closed || stdin.destroyed || signal?.aborted) {
      resolve('closed');
      return;
    }
    const done = () => resolve('closed');
    closeListener = done;
    stdin.once('close', done);
    if (signal) {
      stopListener = done;
      signal.addEventListener('abort', done, { once: true });
    }
  });
  try {
    const activeReader = source.getReader();
    reader = activeReader;
    for (;;) {
      if (stdin.closed || stdin.destroyed || signal?.aborted) break;
      const readPromise = activeReader.read();
      readPending = true;
      void readPromise.then(
        () => {
          readPending = false;
        },
        () => {
          readPending = false;
        },
      );
      const next = await Promise.race([readPromise, closed]);
      if (next === 'closed') break;
      if (next.done) {
        endedNaturally = true;
        break;
      }
      const chunk: unknown = next.value;
      if (!(chunk instanceof Uint8Array)) {
        throw new TypeError('Streamed stdin chunks must be Uint8Array');
      }
      if (chunk.byteLength > max - written) {
        throw new NativeCommandError('COMMAND_LIMIT', 'stdin exceeds maxStdinBytes', {
          reason: 'stdin-budget',
        });
      }
      if (chunk.byteLength === 0) continue;
      written += chunk.byteLength;
      if (stdin.closed || stdin.destroyed || signal?.aborted) break;
      if (!stdin.write(chunk)) {
        if (stdin.closed || stdin.destroyed || signal?.aborted) break;
        let onDrain: (() => void) | undefined;
        try {
          const drained = new Promise<'drained'>((resolve) => {
            onDrain = () => resolve('drained');
            stdin.once('drain', onDrain);
          });
          if ((await Promise.race([drained, closed])) === 'closed') break;
        } finally {
          if (onDrain) stdin.off('drain', onDrain);
        }
      }
    }
    if (endedNaturally && !stdin.closed && !stdin.destroyed) stdin.end();
  } catch (error) {
    if (!stdin.destroyed) stdin.destroy();
    onFailure(error instanceof Error ? error : new Error(String(error)));
  } finally {
    if (closeListener) stdin.off('close', closeListener);
    if (stopListener && signal) signal.removeEventListener('abort', stopListener);
    if (reader) {
      if (readPending || !endedNaturally) {
        void reader.cancel().catch(() => undefined);
      }
      try {
        reader.releaseLock();
      } catch {
        // Ignore if stream runtime refuses releaseLock while a read is pending.
      }
    }
  }
}

/** Install every observation before starting stdin or invoking an admission callback. */
export function launchNativeCommand({
  options,
  driver,
  signal,
  onSpawn,
  onFailure,
  onInputFailure,
  onAcquired,
}: {
  options: ParsedNativeCommandOptions;
  driver: NativeCommandLaunchDriver | undefined;
  /** Command lifetime signal: aborts stdin pumping when the command ends. */
  signal?: AbortSignal;
  /** Called once the real child exists, when the command starts. */
  onSpawn?: (child: OwnedChild) => void;
  /** The process failed to start or reported an error. */
  onFailure: (error: Error) => void;
  /** Writing stdin failed for a reason other than a closed pipe. */
  onInputFailure: (error: Error) => void;
  /** The transport exists; fires before any observation or stdin write. */
  onAcquired: (transport: NativeCommandTransport) => void;
}) {
  let native: OwnedChild | undefined;
  const launch = driver?.launch;
  const env =
    options.envPolicy === 'ambient'
      ? { ...process.env, ...options.env }
      : (options.env ?? {});
  const { executable, args } = commandWithRights({ ...options, env });
  const spawnInput = {
    executable,
    args,
    cwd: options.cwd,
    env: commandEnv(args, env),
    // A command in the caller's group is never a group leader of its own.
    group: options.group === 'own' && (driver?.group ?? true),
    ownerLoss:
      options.ownerLoss === 'terminate' || driver?.cwdDescriptor !== undefined
        ? resolveOwnerLossGuardInvocation({
            fallbackEntry: ownerLossGuardEntry(),
            signalTarget: options.stop.target,
            ...(driver?.cwdDescriptor !== undefined && {
              cwdDescriptor: driver.cwdDescriptor,
            }),
          })
        : undefined,
  };
  let inherited: NativeCommandLaunchedProcess | undefined;
  if (!launch) {
    if (options.stdio === 'inherit') inherited = spawnInheritedCommand(spawnInput);
    else native = spawnOwnedCommand(spawnInput);
  }
  const child: NativeCommandLaunchedProcess | undefined = launch
    ? launch()
    : (native ?? inherited);
  if (!child) throw new Error('Native command launcher did not supply a process');
  const transport = createCommandTransport(child);
  onAcquired(transport);
  transport.observe(onFailure);
  const pipes = transport.capture();
  const stdout = outputStream(
    pipes.stdout,
    transport.closed,
    driver?.maxBufferedBytes ?? 1024 * 1024,
  );
  transport.pipeDestructor('stdout', () => stdout.destroy());
  const stderr = outputStream(
    pipes.stderr,
    transport.closed,
    driver?.maxBufferedBytes ?? 1024 * 1024,
  );
  transport.pipeDestructor('stderr', () => stderr.destroy());
  const stdin = transport.stdin;
  stdin?.on('error', (error) => {
    if (errnoOf(error) !== 'EPIPE') onInputFailure(error);
  });
  return {
    ...transport,
    stdout: stdout.bytes,
    stderr: stderr.bytes,
    async start() {
      if (native) onSpawn?.(native);
      const pid = await awaitCommandStart(child);
      if (options.stdin instanceof ReadableStream) {
        if (stdin)
          void pumpStdin(
            options.stdin,
            stdin,
            options.maxStdinBytes,
            onInputFailure,
            signal,
          );
      } else {
        stdin?.end(options.stdin);
      }
      return pid;
    },
  };
}
