/**
 * Bounded external media tool execution (`ffmpeg` / `ffprobe`) for `stitchkit/telegram`.
 *
 * Uses `node:child_process` `spawn` with own process-group termination on POSIX,
 * bounded stdout/stderr collection, and `withSignalDeadline` so cancellations and
 * timeouts leave zero orphan processes and zero Bun-specific types.
 */

import { spawn } from 'node:child_process';
import { abortReason } from '../internal/abort-race';
import { assertTimerMs, withSignalDeadline } from '../internal/deadline';
import { errnoOf } from '../internal/errno';

/** Why a Telegram media inspection or preparation call failed. */
export type TelegramMediaRefusal =
  | 'tool-unavailable'
  | 'command-failed'
  | 'timeout'
  | 'invalid-mp4'
  | 'missing-video-stream'
  | 'missing-audio-stream'
  | 'invalid-aspect-ratio'
  | 'invalid-rotation'
  | 'invalid-offset'
  | 'cover-too-large'
  | 'thumbnail-too-large';

/** Structured error thrown by `hasMp4Faststart`, `probeTelegramVideo`, `prepareTelegramVideo`, and `prepareTelegramVoice`. */
export class TelegramMediaError extends Error {
  readonly reason: TelegramMediaRefusal;
  readonly tool?: string;
  readonly exitCode?: number | null;

  constructor(
    reason: TelegramMediaRefusal,
    details: {
      readonly message?: string;
      readonly tool?: string;
      readonly exitCode?: number | null;
      readonly cause?: unknown;
    } = {},
  ) {
    const fallback = details.tool
      ? `Telegram media ${reason} (${details.tool})`
      : `Telegram media ${reason}`;
    super(
      details.message ?? fallback,
      details.cause !== undefined ? { cause: details.cause } : undefined,
    );
    this.name = 'TelegramMediaError';
    this.reason = reason;
    if (details.tool !== undefined) this.tool = details.tool;
    if (details.exitCode !== undefined) this.exitCode = details.exitCode;
  }
}

export interface RunTelegramMediaCommandOptions {
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly maxOutputBytes?: number;
}

const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024;
const UNAVAILABLE_ERRNO = new Set(['ENOENT', 'EACCES', 'ENOTDIR']);

function killProcessGroup(pid: number | undefined, fallbackKill: () => void): void {
  if (pid !== undefined && process.platform !== 'win32') {
    try {
      process.kill(-pid, 'SIGKILL');
      return;
    } catch {
      // Fall through to direct child kill when the process group already ended.
    }
  }
  try {
    fallbackKill();
  } catch {
    // Child already exited.
  }
}

/** Run `ffmpeg` or `ffprobe` directly without a shell, bounded by `timeoutMs`, `signal`, and `maxOutputBytes`. */
export async function runTelegramMediaCommand(
  executable: string,
  args: readonly string[],
  options: RunTelegramMediaCommandOptions,
): Promise<string> {
  assertTimerMs('timeoutMs', options.timeoutMs);
  if (options.signal?.aborted) throw abortReason(options.signal);
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;

  return withSignalDeadline(
    options.timeoutMs,
    options.signal,
    () =>
      new TelegramMediaError('timeout', {
        tool: executable,
        message: `Telegram media command "${executable}" timed out after ${options.timeoutMs}ms`,
      }),
    (runSignal) =>
      new Promise<string>((resolve, reject) => {
        const child = spawn(executable, args, {
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
        });

        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let settled = false;
        let abortTriggered: unknown;

        const finish = (
          outcome: { ok: true; stdout: string } | { ok: false; error: unknown },
        ): void => {
          if (settled) return;
          settled = true;
          runSignal.removeEventListener('abort', onAbort);
          if (outcome.ok) resolve(outcome.stdout);
          else reject(outcome.error);
        };

        const onAbort = (): void => {
          abortTriggered = options.signal?.aborted
            ? abortReason(options.signal)
            : abortReason(runSignal);
          killProcessGroup(child.pid, () => child.kill('SIGKILL'));
        };

        if (runSignal.aborted) {
          onAbort();
        } else {
          runSignal.addEventListener('abort', onAbort, { once: true });
        }

        child.stdout.on('data', (chunk: Buffer) => {
          stdoutBytes += chunk.byteLength;
          if (stdoutBytes > maxOutputBytes) {
            abortTriggered = new TelegramMediaError('command-failed', {
              tool: executable,
              message: `Telegram media command "${executable}" stdout exceeded ${maxOutputBytes} bytes`,
            });
            killProcessGroup(child.pid, () => child.kill('SIGKILL'));
            return;
          }
          stdoutChunks.push(chunk);
        });

        child.stderr.on('data', (chunk: Buffer) => {
          if (stderrBytes >= maxOutputBytes) return;
          const remaining = maxOutputBytes - stderrBytes;
          const slice =
            chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
          stderrBytes += slice.byteLength;
          stderrChunks.push(slice);
        });

        child.once('error', (error) => {
          const code = errnoOf(error);
          if (code !== undefined && UNAVAILABLE_ERRNO.has(code)) {
            finish({
              ok: false,
              error: new TelegramMediaError('tool-unavailable', {
                tool: executable,
                message: `Telegram media tool "${executable}" is not available (${code})`,
                cause: error,
              }),
            });
            return;
          }
          finish({
            ok: false,
            error: new TelegramMediaError('command-failed', {
              tool: executable,
              cause: error,
            }),
          });
        });

        child.once('close', (exitCode) => {
          if (abortTriggered !== undefined) {
            finish({ ok: false, error: abortTriggered });
            return;
          }
          if (exitCode !== 0) {
            const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim();
            finish({
              ok: false,
              error: new TelegramMediaError('command-failed', {
                tool: executable,
                exitCode,
                message:
                  stderrText.length > 0
                    ? `Telegram media tool "${executable}" failed (${exitCode}): ${stderrText}`
                    : `Telegram media tool "${executable}" failed (${String(exitCode)})`,
              }),
            });
            return;
          }
          finish({
            ok: true,
            stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          });
        });
      }),
  );
}
