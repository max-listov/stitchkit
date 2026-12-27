import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { abortReason } from '../internal/abort-race';
import { assertTimerMs, withSignalDeadline } from '../internal/deadline';
import { NativeCommandError } from '../process/contract';
import { waitForProcessGroupExit } from '../process/group-settlement';
import { spawnOwnedCommand } from '../process/owned-child';
import {
  abortOwnerLossLaunch,
  awaitOwnerLossHandshake,
  closeOwnerLossControl,
} from '../process/owner-loss-control';
import { ownerLossAvailable } from '../process/owner-loss-protocol';

const DEFAULT_TIMEOUT_MS = 15_000;
const GROUP_CLEANUP_MS = 5_000;

/** Configuration for verifying that a built entry handles `bootstrapPackageProcess()`. */
export interface BootstrapPackageProcessProbeOptions {
  /** Path to the built JS bundle or compiled executable under test. */
  readonly entry: string;
  /** How to launch `entry`: `'module'` (default) runs it with the current runtime; `'compiled'` executes it directly. */
  readonly kind?: 'module' | 'compiled';
  /** Target executable the entry's owner-loss guard is asked to start. */
  readonly executable: string;
  /** Arguments forwarded to `executable` (defaults to `[]`). */
  readonly args?: readonly string[];
  /** Working directory for the spawned process (defaults to the current directory). */
  readonly cwd?: string;
  /** Environment delivered to `executable` alone, never to the intermediate guard (defaults to `process.env`). */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Maximum milliseconds to wait for the guarded command to settle (default 15 000). */
  readonly timeoutMs?: number;
}

/** Observed outcome of invoking a built entry through the package's owner-loss guard protocol. */
export type BootstrapPackageProcessProbeResult =
  | {
      /** `bootstrapPackageProcess()` claimed the invocation and started `executable`. */
      readonly outcome: 'started';
      /** PID of the target command reported by the guard handshake. */
      readonly commandPid: number;
      readonly exitCode: number | null;
      readonly signal: string | null;
      readonly stdout: string;
      readonly stderr: string;
    }
  | {
      /** `bootstrapPackageProcess()` claimed the invocation and refused `executable`. */
      readonly outcome: 'unavailable';
      /** Reason reported by the guard for refusing the command. */
      readonly message: string;
      /** Optional errno or error code reported by the guard (for example `'ENOENT'`). */
      readonly code?: string;
      readonly exitCode: number | null;
      readonly signal: string | null;
      readonly stdout: string;
      readonly stderr: string;
    }
  | {
      /** The entry exited without completing the package guard handshake. */
      readonly outcome: 'ignored';
      readonly message: string;
      readonly exitCode: number | null;
      readonly signal: string | null;
      readonly stdout: string;
      readonly stderr: string;
    };

/**
 * Invoke a built JS bundle or compiled executable through the package's owner-loss guard protocol
 * to verify that it calls `bootstrapPackageProcess()` before application startup without coupling
 * tests to internal argv flags, control descriptors or carried environment variables.
 */
export async function probeBootstrapPackageProcess(
  options: BootstrapPackageProcessProbeOptions,
): Promise<BootstrapPackageProcessProbeResult> {
  assertTimerMs('probeBootstrapPackageProcess timeoutMs', options.timeoutMs);
  if (!ownerLossAvailable(process.platform)) {
    throw new NativeCommandError(
      'COMMAND_UNAVAILABLE',
      `probeBootstrapPackageProcess requires Linux or macOS, received ${process.platform}`,
    );
  }
  if (typeof options.entry !== 'string' || options.entry.trim() === '') {
    throw new TypeError(
      'probeBootstrapPackageProcess: entry must be a non-empty file path',
    );
  }
  if (typeof options.executable !== 'string' || options.executable.trim() === '') {
    throw new TypeError(
      'probeBootstrapPackageProcess: executable must be a non-empty command name or path',
    );
  }
  if (
    options.kind !== undefined &&
    options.kind !== 'module' &&
    options.kind !== 'compiled'
  ) {
    throw new TypeError(
      `probeBootstrapPackageProcess: kind must be "module" or "compiled", received ${String(options.kind)}`,
    );
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const resolvedEntry = await realpath(resolve(options.entry));
  const compiled = options.kind === 'compiled';

  const child = spawnOwnedCommand({
    executable: options.executable,
    args: options.args ?? [],
    cwd: options.cwd,
    env: options.env,
    group: true,
    ownerLoss: {
      entry: resolvedEntry,
      signalTarget: 'group',
      compiled,
    },
  });
  child.stdin.end();

  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  child.stdout.on('data', (chunk: Buffer | Uint8Array | string) => {
    stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  });
  child.stderr.on('data', (chunk: Buffer | Uint8Array | string) => {
    stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  });

  const closed = new Promise<{ exitCode: number | null; signal: string | null }>(
    (resolveClose, rejectClose) => {
      child.once('error', (error: Error) => {
        closeOwnerLossControl(child);
        rejectClose(error);
      });
      child.once('close', (exitCode: number | null, signal: string | null) => {
        resolveClose({ exitCode, signal });
      });
    },
  );
  // Ensure any late rejection after timeout does not surface as an unhandled rejection.
  void closed.catch(() => undefined);

  return await withSignalDeadline(
    timeoutMs,
    undefined,
    () => new Error(`probeBootstrapPackageProcess timed out after ${timeoutMs} ms`),
    async (signal) => {
      let aborted = false;
      const onAbort = () => {
        aborted = true;
        closeOwnerLossControl(child);
        abortOwnerLossLaunch(child.pid);
        child.stdout.destroy();
        child.stderr.destroy();
      };
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        const [handshake, exit] = await Promise.all([
          awaitOwnerLossHandshake(child),
          closed,
        ]);
        if (aborted) {
          await waitForProcessGroupExit(
            child.pid,
            performance.now() + GROUP_CLEANUP_MS,
            async () => {
              abortOwnerLossLaunch(child.pid);
              return true;
            },
          );
          throw abortReason(signal);
        }
        const stdout = Buffer.concat(stdoutChunks).toString('utf8');
        const stderr = Buffer.concat(stderrChunks).toString('utf8');
        if (handshake?.kind === 'started') {
          return {
            outcome: 'started',
            commandPid: handshake.pid,
            exitCode: exit.exitCode,
            signal: exit.signal,
            stdout,
            stderr,
          };
        }
        if (handshake?.kind === 'unavailable') {
          return {
            outcome: 'unavailable',
            message: handshake.message,
            ...(handshake.code !== undefined ? { code: handshake.code } : {}),
            exitCode: exit.exitCode,
            signal: exit.signal,
            stdout,
            stderr,
          };
        }
        return {
          outcome: 'ignored',
          message:
            handshake?.message ??
            'Owner-loss guard exited without completing the handshake',
          exitCode: exit.exitCode,
          signal: exit.signal,
          stdout,
          stderr,
        };
      } finally {
        signal.removeEventListener('abort', onAbort);
        closeOwnerLossControl(child);
      }
    },
  );
}
