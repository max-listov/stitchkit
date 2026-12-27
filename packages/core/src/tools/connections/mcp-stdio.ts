import { raceAbort } from '../../internal/abort-race';
import type { OwnedChild } from '../../process/bun-child';
import { awaitCommandStart } from '../../process/owner-loss-control';
import {
  ConnectionProcessError,
  type ConnectionProcessFailureReason,
  ConnectionResponseTooLargeError,
  ConnectionTimeoutError,
} from './errors';
import { type JsonRpcAnswer, type JsonRpcRequest, unwrap } from './json-rpc';
import { withConnectionDeadline } from './limits';
import {
  appendStderrTail,
  attachStderrPipe,
  buildServerMessageAnswer,
  buildStdioProcessError,
  createBoundedLineReader,
  decodeJsonRpcFrame,
  spawnStdioChild,
  stopStdioChild,
  writeJsonRpcLine,
} from './mcp-stdio-process';
import {
  type ConnectionReadContext,
  connectionReadContext,
  type McpPhaseLimits,
  mcpOperation,
  resolveMcpLimits,
} from './operation-limits';
import type { McpConnectionLimits, McpStdioConnectionTransport } from './types';

const PROTOCOL_VERSION = '2024-11-05';

interface PendingRpc {
  readonly id: number;
  readonly context: ConnectionReadContext;
  resolve(value: unknown): void;
  reject(error: unknown): void;
}

interface ActiveStdioSession {
  readonly child: OwnedChild;
  readonly guarded: boolean;
  readonly closed: Promise<void>;
  readonly pending: Map<number, PendingRpc>;
  stderrTail: string;
  nextId: number;
  starting: Promise<void> | undefined;
  stopping: Promise<void> | undefined;
  failed: boolean;
  exitCode: number | null;
  signalCode: string | null;
}

export interface McpStdioClientOptions {
  transport: McpStdioConnectionTransport;
  timeoutMs?: number;
  maxResponseBytes?: number;
  limits?: McpConnectionLimits;
}

/**
 * Persistent MCP client over a local stdio child process spawned with `spawnOwnedCommand`.
 *
 * One process is started on discovery and stays alive until `close()`. Any timeout, caller abort,
 * crash, or invalid/oversized line stops the process (and its process group) and fails in-flight
 * calls with a named error; a subsequent call spawns a fresh process.
 */
export class McpStdioClient {
  private readonly limits: McpPhaseLimits;
  private session: ActiveStdioSession | undefined;
  private lastStop: Promise<void> | undefined;
  private closed = false;

  constructor(
    private readonly connectionName: string,
    private readonly options: McpStdioClientOptions,
  ) {
    this.limits = resolveMcpLimits(options);
  }

  /** Read one page of `tools/list`, starting the process when it does not run yet. */
  async listTools(params: Record<string, unknown>): Promise<unknown> {
    return this.sendRequest(await this.ensureSession(), 'tools/list', params);
  }

  /** Call one MCP tool on the live process, spawning a fresh process if the previous one ended. */
  async callTool(name: string, args: unknown, signal?: AbortSignal): Promise<unknown> {
    const session = await this.ensureSession(signal);
    return this.sendRequest(session, 'tools/call', { name, arguments: args }, signal);
  }

  /** Permanently close this client and stop any running process and its descendants. */
  async close(): Promise<void> {
    this.closed = true;
    const active = this.session;
    this.session = undefined;
    if (active) {
      active.failed = true;
      this.rejectPending(active, (entry) =>
        this.processError(
          `MCP connection "${this.connectionName}" was closed`,
          'closed',
          entry.context,
          active,
        ),
      );
      await this.trackStop(stopStdioChild(active));
    } else if (this.lastStop) {
      await this.lastStop.catch(() => undefined);
    }
  }

  private closedError(
    context?: ConnectionReadContext,
    session?: ActiveStdioSession,
    cause?: unknown,
  ): ConnectionProcessError {
    if (session) {
      return this.processError(
        `MCP connection "${this.connectionName}" was closed`,
        'closed',
        context,
        session,
        cause,
      );
    }
    return new ConnectionProcessError(
      this.connectionName,
      `MCP connection "${this.connectionName}" was closed`,
      { reason: 'closed', operation: 'tools/call', phase: 'call' },
    );
  }

  private async ensureSession(signal?: AbortSignal): Promise<ActiveStdioSession> {
    if (this.closed) throw this.closedError();
    signal?.throwIfAborted();
    if (this.lastStop) {
      const waiting = this.lastStop.catch(() => undefined);
      await (signal ? raceAbort(waiting, signal) : waiting);
      if (this.closed) throw this.closedError();
    }
    const session =
      this.session && !this.session.failed ? this.session : this.startSession();
    const { starting } = session;
    if (starting) await (signal ? raceAbort(starting, signal) : starting);
    if (this.closed) throw this.closedError();
    return session;
  }

  /**
   * Start one process that every waiting call shares. No caller's signal reaches it: a call that
   * is cancelled stops waiting, and the start goes on for the others.
   */
  private startSession(): ActiveStdioSession {
    const session = this.spawnSession();
    this.session = session;
    session.starting = this.handshake(session).then(
      () => {
        session.starting = undefined;
      },
      async (error: unknown) => {
        await this.failAndStop(session, 'start-failed', error);
        throw error;
      },
    );
    // Every caller may have stopped waiting; the next call sees `failed` and starts again.
    void session.starting.catch(() => undefined);
    return session;
  }

  private spawnSession(): ActiveStdioSession {
    const { transport } = this.options;
    const { child, guarded } = spawnStdioChild(transport);
    const closedDeferred = Promise.withResolvers<void>();
    const session: ActiveStdioSession = {
      child,
      guarded,
      closed: closedDeferred.promise,
      pending: new Map(),
      stderrTail: '',
      nextId: 1,
      starting: undefined,
      stopping: undefined,
      failed: false,
      exitCode: null,
      signalCode: null,
    };

    attachStderrPipe(child, transport.onStderr, (chunk) => {
      session.stderrTail = appendStderrTail(session.stderrTail, chunk);
    });

    const readStdout = createBoundedLineReader({
      activeLimit: () => this.activeLineLimit(session),
      isClosed: () => session.failed,
      onProgress: () => {
        for (const entry of session.pending.values()) entry.context.touch?.();
      },
      onLine: (line, lineBytes) => this.handleStdoutLine(session, line, lineBytes),
      onOverLimit: (maxBytes, observedBytes) => {
        void this.failOversizedLine(session, maxBytes, observedBytes);
      },
    });
    child.stdout.on('data', readStdout);

    let spawnError: Error | undefined;
    child.on('error', (error: Error) => {
      spawnError = error;
    });
    child.stdin.on('error', () => {
      // Closed stdin surfaces via child close/exit.
    });
    child.once('exit', (code: number | null, sig: string | null) => {
      session.exitCode = code;
      session.signalCode = sig;
    });
    child.once('close', (code: number | null, sig: string | null) => {
      session.exitCode = code;
      session.signalCode = sig;
      closedDeferred.resolve();
      if (!session.failed) {
        session.failed = true;
        if (this.session === session) this.session = undefined;
        const reason: ConnectionProcessFailureReason = spawnError
          ? 'start-failed'
          : 'exited';
        const summary = spawnError
          ? `MCP connection "${this.connectionName}" failed to start`
          : `MCP connection "${this.connectionName}" process exited unexpectedly (${code !== null ? `code ${code}` : `signal ${sig ?? 'unknown'}`})`;
        this.rejectPending(session, (entry) =>
          this.processError(summary, reason, entry.context, session, spawnError),
        );
      }
    });

    return session;
  }

  private async handshake(session: ActiveStdioSession): Promise<void> {
    const startContext = connectionReadContext('initialize', this.limits);
    await withConnectionDeadline(
      this.connectionName,
      startContext,
      undefined,
      async (scoped) => {
        try {
          const started = awaitCommandStart(session.child);
          await (scoped.signal ? raceAbort(started, scoped.signal) : started);
        } catch (cause) {
          if (this.closed) throw this.closedError(scoped, session, cause);
          if (cause instanceof ConnectionTimeoutError || scoped.signal?.aborted) {
            throw cause;
          }
          throw this.processError(
            `MCP connection "${this.connectionName}" failed to start`,
            'start-failed',
            scoped,
            session,
            cause,
          );
        }
      },
    );
    await this.sendRequest(session, 'initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'stitchkit', version: '0.0.0' },
    });
    await this.writeLine(session, {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
  }

  private async sendRequest(
    session: ActiveStdioSession,
    method: string,
    params: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const context = connectionReadContext(mcpOperation(method), this.limits);
    const id = session.nextId++;
    const message: JsonRpcRequest = { jsonrpc: '2.0', id, method, params };
    try {
      return await withConnectionDeadline(
        this.connectionName,
        context,
        signal,
        async (scoped) => {
          if (session.failed) {
            throw this.closed
              ? this.closedError(scoped, session)
              : this.processError(
                  `MCP connection "${this.connectionName}" process is no longer running`,
                  'exited',
                  scoped,
                  session,
                );
          }
          const pending = Promise.withResolvers<unknown>();
          session.pending.set(id, {
            id,
            context: scoped,
            resolve: pending.resolve,
            reject: pending.reject,
          });
          await this.writeLine(session, message);
          return await pending.promise;
        },
      );
    } catch (error) {
      session.pending.delete(id);
      if (error instanceof ConnectionTimeoutError || signal?.aborted) {
        await this.failAndStop(session, 'process-reset', error);
      }
      throw error;
    }
  }

  private writeLine(
    session: ActiveStdioSession,
    message: JsonRpcRequest | JsonRpcAnswer,
  ): Promise<void> {
    return writeJsonRpcLine(session.child, message, (detail, cause) =>
      this.closed
        ? this.closedError(undefined, session, cause)
        : this.processError(
            `MCP connection "${this.connectionName}" ${detail}`,
            'exited',
            undefined,
            session,
            cause,
          ),
    );
  }

  private activeLineLimit(session: ActiveStdioSession): number {
    let limit = 0;
    for (const entry of session.pending.values()) {
      if (entry.context.maxResponseBytes > limit) limit = entry.context.maxResponseBytes;
    }
    return limit > 0 ? limit : this.limits.call.maxResponseBytes;
  }

  private handleStdoutLine(
    session: ActiveStdioSession,
    rawLine: Uint8Array,
    lineBytes: number,
  ): boolean {
    const decoded = decodeJsonRpcFrame(rawLine);
    if (!decoded.ok) {
      void this.failInvalidFrame(session, decoded.cause);
      return false;
    }
    const { payload } = decoded;
    if (typeof payload.method === 'string') {
      const reply = buildServerMessageAnswer(payload.id, payload.method);
      if (!reply.ok) {
        void this.failInvalidFrame(session);
        return false;
      }
      if (reply.answer !== undefined) {
        void this.writeLine(session, reply.answer).catch(() => undefined);
      }
      return true;
    }
    if (typeof payload.id !== 'number') {
      void this.failInvalidFrame(session);
      return false;
    }
    const entry = session.pending.get(payload.id);
    if (!entry) return true;
    entry.context.observedReadBytes += lineBytes;
    if (lineBytes > entry.context.maxResponseBytes) {
      session.pending.delete(payload.id);
      const tooLarge = new ConnectionResponseTooLargeError(
        this.connectionName,
        entry.context.maxResponseBytes,
        { ...entry.context, observedReadBytes: lineBytes },
      );
      void this.failAndStop(session, 'process-reset', tooLarge).finally(() => {
        entry.reject(tooLarge);
      });
      return false;
    }
    session.pending.delete(payload.id);
    try {
      entry.resolve(unwrap(payload, entry.id, this.connectionName));
    } catch (error) {
      entry.reject(error);
    }
    return true;
  }

  private failOversizedLine(
    session: ActiveStdioSession,
    maxBytes: number,
    observedReadBytes: number,
  ): Promise<void> {
    return this.failFrame(
      session,
      (entry) =>
        new ConnectionResponseTooLargeError(this.connectionName, maxBytes, {
          ...entry.context,
          observedReadBytes,
        }),
    );
  }

  private failInvalidFrame(session: ActiveStdioSession, cause?: unknown): Promise<void> {
    return this.failFrame(session, (entry) =>
      this.processError(
        `MCP connection "${this.connectionName}" emitted an invalid JSON-RPC frame`,
        'invalid-frame',
        entry.context,
        session,
        cause,
      ),
    );
  }

  /** Stop first: the tail of stderr that explains a bad line is complete only then. */
  private async failFrame(
    session: ActiveStdioSession,
    buildError: (entry: PendingRpc) => Error,
  ): Promise<void> {
    if (session.failed) return;
    session.failed = true;
    if (this.session === session) this.session = undefined;
    await this.trackStop(stopStdioChild(session)).catch(() => undefined);
    this.rejectPending(session, buildError);
  }

  private async failAndStop(
    session: ActiveStdioSession,
    reason: ConnectionProcessFailureReason,
    cause: unknown,
  ): Promise<void> {
    if (session.failed) {
      if (session.stopping) await session.stopping.catch(() => undefined);
      return;
    }
    session.failed = true;
    if (this.session === session) this.session = undefined;
    const pending = [...session.pending.values()];
    session.pending.clear();
    const stopPromise = this.trackStop(stopStdioChild(session)).catch(() => undefined);
    for (const entry of pending) {
      entry.reject(
        this.processError(
          `MCP connection "${this.connectionName}" process stopped while request was in flight`,
          reason,
          entry.context,
          session,
          cause,
        ),
      );
    }
    await stopPromise;
  }

  private rejectPending(
    session: ActiveStdioSession,
    buildError: (entry: PendingRpc) => Error,
  ): void {
    const entries = [...session.pending.values()];
    session.pending.clear();
    for (const entry of entries) entry.reject(buildError(entry));
  }

  private processError(
    message: string,
    reason: ConnectionProcessFailureReason,
    context: ConnectionReadContext | undefined,
    session: ActiveStdioSession,
    cause?: unknown,
  ): ConnectionProcessError {
    return buildStdioProcessError(
      this.connectionName,
      message,
      reason,
      context,
      session,
      cause,
    );
  }

  private trackStop(promise: Promise<void>): Promise<void> {
    const tracked = promise.finally(() => {
      if (this.lastStop === tracked) this.lastStop = undefined;
    });
    this.lastStop = tracked;
    return tracked;
  }
}
