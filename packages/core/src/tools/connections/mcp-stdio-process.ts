import { isAbsolute } from 'node:path';
import { isRecord } from '../../internal/typed';
import type { OwnedChild } from '../../process/bun-child';
import { commandCleanupError, waitForCommandClose } from '../../process/group';
import { spawnOwnedCommand } from '../../process/owned-child';
import { ownerLossGuardEntry } from '../../process/owner-loss-guard';
import {
  ownerLossAvailable,
  resolveOwnerLossGuardInvocation,
} from '../../process/owner-loss-protocol';
import { signalCommandChild } from '../../process/terminate';
import { ConnectionProcessError, type ConnectionProcessFailureReason } from './errors';
import type { JsonRpcAnswer, JsonRpcRequest } from './json-rpc';
import type { ConnectionReadContext } from './operation-limits';
import type { McpConnectionTransport, McpStdioConnectionTransport } from './types';

const STDERR_TAIL_MAX_CHARS = 4_096;
const STDERR_TRUNCATED_PREFIX = '[...earlier stderr omitted]\n';
const STOP_GRACE_MS = 150;
const STOP_CLEANUP_TIMEOUT_MS = 5_000;

/** Build a JSON-RPC answer for a server-initiated request (`ping` succeeds, others return Method not found). */
export function buildServerMessageAnswer(
  id: unknown,
  method: string,
): { readonly ok: true; readonly answer?: JsonRpcAnswer } | { readonly ok: false } {
  if (id === undefined) return { ok: true };
  if (typeof id !== 'number' && typeof id !== 'string') return { ok: false };
  const answer: JsonRpcAnswer =
    method === 'ping'
      ? { jsonrpc: '2.0', id, result: {} }
      : { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } };
  return { ok: true, answer };
}

/** Parse one raw stdout JSON-RPC 2.0 frame, returning `{ ok: false, cause? }` on malformed input. */
export function decodeJsonRpcFrame(
  rawLine: Uint8Array,
):
  | { readonly ok: true; readonly payload: Record<string, unknown> }
  | { readonly ok: false; readonly cause?: unknown } {
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder().decode(rawLine));
  } catch (cause) {
    return { ok: false, cause };
  }
  if (!isRecord(payload) || payload.jsonrpc !== '2.0') {
    return { ok: false };
  }
  return { ok: true, payload };
}

/** Build a {@link ConnectionProcessError} carrying the session's captured stderr/exit metadata. */
export function buildStdioProcessError(
  connectionName: string,
  message: string,
  reason: ConnectionProcessFailureReason,
  context: ConnectionReadContext | undefined,
  session: {
    readonly stderrTail: string;
    readonly exitCode: number | null;
    readonly signalCode: string | null;
  },
  cause?: unknown,
): ConnectionProcessError {
  return new ConnectionProcessError(connectionName, message, {
    reason,
    ...(context && { operation: context.operation, phase: context.phase }),
    ...(session.stderrTail && { stderrTail: session.stderrTail }),
    ...(session.exitCode !== null && { exitCode: session.exitCode }),
    ...(session.signalCode !== null && { signal: session.signalCode }),
    ...(cause !== undefined && { cause }),
  });
}

/** Narrow a connection transport to the local stdio form. */
export function isMcpStdioTransport(
  transport: McpConnectionTransport,
): transport is McpStdioConnectionTransport {
  return 'command' in transport;
}

/** Validate local stdio transport fields eagerly at `defineMcpClientConnection` time. */
export function assertMcpStdioTransport(
  transport: McpStdioConnectionTransport,
  connectionName: string,
): void {
  if ('url' in transport && transport.url !== undefined) {
    throw new TypeError(
      `MCP connection "${connectionName}" cannot combine stdio command with HTTP url`,
    );
  }
  if (
    typeof transport.command !== 'string' ||
    transport.command.length === 0 ||
    transport.command.includes('\0') ||
    !isAbsolute(transport.command)
  ) {
    throw new TypeError(
      `MCP connection "${connectionName}" stdio command must be an absolute path`,
    );
  }
  if (
    typeof transport.cwd !== 'string' ||
    transport.cwd.length === 0 ||
    transport.cwd.includes('\0') ||
    !isAbsolute(transport.cwd)
  ) {
    throw new TypeError(
      `MCP connection "${connectionName}" stdio cwd must be an absolute path`,
    );
  }
  if (transport.args !== undefined) {
    if (
      !Array.isArray(transport.args) ||
      transport.args.some((arg) => typeof arg !== 'string' || arg.includes('\0'))
    ) {
      throw new TypeError(
        `MCP connection "${connectionName}" stdio args must be strings without NUL bytes`,
      );
    }
  }
  if (transport.env !== undefined) {
    if (!isRecord(transport.env)) {
      throw new TypeError(
        `MCP connection "${connectionName}" stdio env must be a string record`,
      );
    }
    for (const [key, value] of Object.entries(transport.env)) {
      if (
        key.length === 0 ||
        key.includes('\0') ||
        typeof value !== 'string' ||
        value.includes('\0')
      ) {
        throw new TypeError(
          `MCP connection "${connectionName}" stdio env entries must be strings without NUL bytes`,
        );
      }
    }
  }
  if (transport.onStderr !== undefined && typeof transport.onStderr !== 'function') {
    throw new TypeError(
      `MCP connection "${connectionName}" stdio onStderr must be a function`,
    );
  }
}

export function concatBytes(parts: readonly Uint8Array[], total: number): Uint8Array {
  if (parts.length === 1 && parts[0]?.byteLength === total) return parts[0];
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    merged.set(part, offset);
    offset += part.byteLength;
  }
  return merged;
}

export function appendStderrTail(current: string, chunk: string): string {
  const combined = current + chunk;
  if (combined.length <= STDERR_TAIL_MAX_CHARS) return combined;
  const keep = STDERR_TAIL_MAX_CHARS - STDERR_TRUNCATED_PREFIX.length;
  const body = combined.startsWith(STDERR_TRUNCATED_PREFIX)
    ? combined.slice(STDERR_TRUNCATED_PREFIX.length)
    : combined;
  return STDERR_TRUNCATED_PREFIX + body.slice(body.length - keep);
}

export interface StoppableStdioSession {
  readonly child: OwnedChild;
  readonly guarded: boolean;
  readonly closed: Promise<void>;
  stopping: Promise<void> | undefined;
}

const NEWLINE_BYTE = 0x0a;
const CR_BYTE = 0x0d;

/** Wire stderr decoding either to `onStderr` or into a bounded rolling tail callback. */
export function attachStderrPipe(
  child: OwnedChild,
  onStderr: ((chunk: string) => void) | undefined,
  onTail: (chunk: string) => void,
): void {
  const decoder = new TextDecoder();
  const deliver = (text: string): void => {
    if (!text) return;
    if (onStderr) {
      try {
        onStderr(text);
      } catch {
        // Observer failures never crash the transport.
      }
    } else {
      onTail(text);
    }
  };
  child.stderr.on('data', (chunk: Uint8Array) => {
    deliver(decoder.decode(chunk, { stream: true }));
  });
  child.stderr.on('end', () => {
    deliver(decoder.decode());
  });
}

/** Stateful bounded newline-delimited byte reader for JSON-RPC stdio frames. */
export function createBoundedLineReader(input: {
  readonly activeLimit: () => number;
  readonly isClosed: () => boolean;
  readonly onProgress: () => void;
  readonly onLine: (line: Uint8Array, lineBytes: number) => boolean;
  readonly onOverLimit: (maxBytes: number, observedBytes: number) => void;
}): (chunk: Uint8Array) => void {
  const chunks: Uint8Array[] = [];
  let bufferedBytes = 0;
  return (chunk: Uint8Array): void => {
    if (input.isClosed() || chunk.byteLength === 0) return;
    input.onProgress();
    let offset = 0;
    while (offset < chunk.byteLength) {
      const nl = chunk.indexOf(NEWLINE_BYTE, offset);
      if (nl === -1) {
        const tail = chunk.subarray(offset);
        chunks.push(tail);
        bufferedBytes += tail.byteLength;
        const ceiling = input.activeLimit();
        if (bufferedBytes > ceiling) {
          chunks.length = 0;
          const observed = bufferedBytes;
          bufferedBytes = 0;
          input.onOverLimit(ceiling, observed);
        }
        return;
      }
      const segment = chunk.subarray(offset, nl);
      const lineBytes = bufferedBytes + segment.byteLength;
      const ceiling = input.activeLimit();
      if (lineBytes > ceiling) {
        chunks.length = 0;
        bufferedBytes = 0;
        input.onOverLimit(ceiling, lineBytes);
        return;
      }
      chunks.push(segment);
      const rawLine = concatBytes(chunks, lineBytes);
      chunks.length = 0;
      bufferedBytes = 0;
      offset = nl + 1;
      const trimmed =
        rawLine.byteLength > 0 && rawLine[rawLine.byteLength - 1] === CR_BYTE
          ? rawLine.subarray(0, rawLine.byteLength - 1)
          : rawLine;
      if (trimmed.byteLength === 0) continue;
      if (!input.onLine(trimmed, lineBytes)) return;
    }
  };
}

/** Write one newline-delimited JSON-RPC message to `child.stdin`, rejecting via `onError`. */
export function writeJsonRpcLine(
  child: OwnedChild,
  message: JsonRpcRequest | JsonRpcAnswer,
  onError: (reason: string, cause?: unknown) => Error,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (child.stdin.destroyed || child.stdin.closed) {
      reject(onError('stdin is closed'));
      return;
    }
    child.stdin.write(`${JSON.stringify(message)}\n`, (error) => {
      if (error) reject(onError('write failed', error));
      else resolve();
    });
  });
}

/** Spawn one owned stdio MCP child with process-group and owner-loss cleanup. */
export function spawnStdioChild(transport: McpStdioConnectionTransport): {
  readonly child: OwnedChild;
  readonly guarded: boolean;
} {
  const guarded = ownerLossAvailable(process.platform);
  const child = spawnOwnedCommand({
    executable: transport.command,
    args: transport.args ?? [],
    cwd: transport.cwd,
    env: { ...(transport.env ?? {}) },
    group: process.platform !== 'win32',
    ...(guarded && {
      ownerLoss: resolveOwnerLossGuardInvocation({
        fallbackEntry: ownerLossGuardEntry(),
        signalTarget: 'group',
      }),
    }),
  });
  return { child, guarded };
}

/** Terminate the owned stdio child and its entire process group/tree, awaiting pipe close. */
export async function stopStdioChild(session: StoppableStdioSession): Promise<void> {
  if (!session.stopping) {
    session.stopping = (async () => {
      try {
        if (!session.child.stdin.destroyed && !session.child.stdin.closed) {
          session.child.stdin.destroy();
        }
        await signalCommandChild(session.child, {
          group: process.platform !== 'win32',
          policy: { target: 'group', signal: 'SIGTERM', graceMs: STOP_GRACE_MS },
          leaderExit: session.closed,
          cleanupTimeoutMs: STOP_CLEANUP_TIMEOUT_MS,
          force: false,
          tree: { guarded: session.guarded },
        });
        await waitForCommandClose(session.closed, STOP_CLEANUP_TIMEOUT_MS);
      } catch (cause) {
        for (const pipe of [
          session.child.stdin,
          session.child.stdout,
          session.child.stderr,
        ]) {
          pipe.destroy();
        }
        throw commandCleanupError(cause);
      }
    })();
  }
  await session.stopping;
}
