import {
  type AuthInfo,
  type McpServer,
  WebStandardStreamableHTTPServerTransport,
} from '@modelcontextprotocol/server';
import { assertTimerMs } from '../../internal/deadline';
import { assertPositiveSafeInteger } from '../../internal/positive-integer';
import { secretsEqual } from '../../internal/secret-equal';
import { isRecord } from '../../internal/typed';
import type { McpCatalogStamp } from './catalog-stamp';
import {
  mcpSessionJsonRpcError,
  parseMcpInitializeBody,
  wrapMcpSseStream,
} from './http-sessions-wire';
import { servedMcpCatalog } from './mount';

const DEFAULT_MAX_SESSIONS = 1024;
const DEFAULT_IDLE_TTL_MS = 1_800_000;

/** Opt-in bounded in-memory Streamable HTTP session policy for `createMcpHandler`. */
export interface McpHttpSessionConfig<TAuth> {
  /**
   * Resolve an authenticated identity to a stable non-empty principal bound to every session.
   * Subsequent requests carrying `Mcp-Session-Id` must resolve to the same principal (compared in
   * constant time); mismatches answer `404` without disclosing whether the session exists.
   */
  readonly principal: (auth: TAuth) => string;
  /** Maximum concurrent active or initializing HTTP MCP sessions. Default `1024`. */
  readonly maxSessions?: number;
  /** Idle session lifetime in milliseconds (up to `MAX_TIMER_MS`). Default `1_800_000` (30 min). */
  readonly idleTtlMs?: number;
}

interface ValidatedMcpHttpSessionConfig<TAuth> {
  readonly principal: (auth: TAuth) => string;
  readonly maxSessions: number;
  readonly idleTtlMs: number;
}

interface McpHttpSession {
  readonly id: string;
  readonly principal: string;
  readonly server: McpServer;
  readonly transport: WebStandardStreamableHTTPServerTransport;
  readonly served: McpCatalogStamp | undefined;
  lastActivityAt: number;
  inFlightPosts: number;
  tearingDown: boolean;
  teardown?: Promise<void>;
}

interface InitializingHandle {
  readonly server: McpServer;
  readonly transport: WebStandardStreamableHTTPServerTransport;
}

export interface McpHttpSessionRuntime<TAuth> {
  handleRequest(
    request: Request,
    auth: TAuth,
    resolveClientId: (principal: string) => string,
    isHandlerClosed: () => boolean,
  ): Promise<Response>;
  close(): Promise<void>;
}

/** Validate `sessions` configuration synchronously before allocating any session state. */
export function validateMcpHttpSessionConfig<TAuth>(
  raw: McpHttpSessionConfig<TAuth>,
): ValidatedMcpHttpSessionConfig<TAuth> {
  if (!isRecord(raw) || typeof raw.principal !== 'function') {
    throw new TypeError(
      '[stitchkit] createMcpHandler: sessions.principal must be a function',
    );
  }
  if (raw.maxSessions !== undefined && typeof raw.maxSessions !== 'number') {
    throw new TypeError(
      '[stitchkit] createMcpHandler: sessions.maxSessions must be a positive integer',
    );
  }
  const maxSessions = raw.maxSessions ?? DEFAULT_MAX_SESSIONS;
  assertPositiveSafeInteger(
    '[stitchkit] createMcpHandler: sessions.maxSessions',
    maxSessions,
  );
  const idleTtlMs = raw.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
  assertTimerMs('[stitchkit] createMcpHandler: sessions.idleTtlMs', idleTtlMs);
  return { principal: raw.principal, maxSessions, idleTtlMs };
}

class McpHttpSessionStore<TAuth> implements McpHttpSessionRuntime<TAuth> {
  private readonly validated: ValidatedMcpHttpSessionConfig<TAuth>;
  private readonly keepAliveMs: number;
  private readonly buildServer: (auth: TAuth) => McpServer;
  private readonly attachCatalogHeader: (
    response: Response,
    served: McpCatalogStamp | undefined,
  ) => Response;
  private readonly sessions = new Map<string, McpHttpSession>();
  private readonly initializingHandles = new Set<InitializingHandle>();
  private readonly activeTeardowns = new Set<Promise<void>>();
  private reservedSlots = 0;
  private closed = false;
  private sweepTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(options: {
    readonly sessions: McpHttpSessionConfig<TAuth>;
    readonly keepAliveMs: number;
    readonly buildServer: (auth: TAuth) => McpServer;
    readonly attachCatalogHeader: (
      response: Response,
      served: McpCatalogStamp | undefined,
    ) => Response;
  }) {
    this.validated = validateMcpHttpSessionConfig(options.sessions);
    this.keepAliveMs = options.keepAliveMs;
    this.buildServer = options.buildServer;
    this.attachCatalogHeader = options.attachCatalogHeader;
  }

  private trackTeardown(work: Promise<void>): Promise<void> {
    this.activeTeardowns.add(work);
    void work.finally(() => {
      this.activeTeardowns.delete(work);
    });
    return work;
  }

  private closePair(
    server: McpServer,
    transport: WebStandardStreamableHTTPServerTransport,
  ): Promise<void> {
    return this.trackTeardown(
      Promise.all([
        server.close().catch(() => undefined),
        transport.close().catch(() => undefined),
      ]).then(() => undefined),
    );
  }

  private clearSweepTimer(): void {
    if (this.sweepTimer !== undefined) {
      clearTimeout(this.sweepTimer);
      this.sweepTimer = undefined;
    }
  }

  private rescheduleSweep(now = Date.now()): void {
    this.clearSweepTimer();
    if (this.closed || this.sessions.size === 0) return;
    let earliestExpiry = Number.POSITIVE_INFINITY;
    for (const session of this.sessions.values()) {
      if (session.tearingDown || session.inFlightPosts > 0) continue;
      const expiresAt = session.lastActivityAt + this.validated.idleTtlMs;
      if (expiresAt < earliestExpiry) earliestExpiry = expiresAt;
    }
    if (!Number.isFinite(earliestExpiry)) return;
    const delay = Math.min(this.validated.idleTtlMs, Math.max(1, earliestExpiry - now));
    this.sweepTimer = setTimeout(() => {
      this.sweepTimer = undefined;
      this.evictExpired(Date.now());
      this.rescheduleSweep();
    }, delay);
    this.sweepTimer.unref?.();
  }

  private teardownSession(session: McpHttpSession): Promise<void> {
    if (session.tearingDown) return session.teardown ?? Promise.resolve();
    session.tearingDown = true;
    this.sessions.delete(session.id);
    this.rescheduleSweep();
    const work = this.closePair(session.server, session.transport);
    session.teardown = work;
    return work;
  }

  private evictExpired(now: number): void {
    for (const session of [...this.sessions.values()]) {
      if (session.tearingDown || session.inFlightPosts > 0) continue;
      if (now - session.lastActivityAt >= this.validated.idleTtlMs) {
        void this.teardownSession(session);
      }
    }
  }

  private async handleExistingSession(
    request: Request,
    sessionId: string,
    principal: string,
    authCarrier: AuthInfo,
  ): Promise<Response> {
    const session = this.sessions.get(sessionId);
    if (!session || session.tearingDown || !secretsEqual(principal, session.principal)) {
      return mcpSessionJsonRpcError(-32001, 'Session not found', 404);
    }
    if (request.method === 'POST') {
      session.inFlightPosts += 1;
      session.lastActivityAt = Date.now();
      this.rescheduleSweep(session.lastActivityAt);
      let released = false;
      const releasePost = (): void => {
        if (released) return;
        released = true;
        session.inFlightPosts -= 1;
        session.lastActivityAt = Date.now();
        if (!session.tearingDown) this.rescheduleSweep(session.lastActivityAt);
      };
      try {
        const response = await session.transport.handleRequest(request, {
          authInfo: authCarrier,
        });
        const answered = response.ok
          ? this.attachCatalogHeader(response, session.served)
          : response;
        return wrapMcpSseStream(answered, { onEnd: releasePost });
      } catch (error) {
        releasePost();
        throw error;
      }
    }
    if (request.method === 'GET') {
      const response = await session.transport.handleRequest(request, {
        authInfo: authCarrier,
      });
      return response.status === 200
        ? wrapMcpSseStream(response, { flushHeaders: true })
        : response;
    }
    const response = await session.transport.handleRequest(request, {
      authInfo: authCarrier,
    });
    if (response.ok) await this.teardownSession(session);
    return response;
  }

  private async handleInitializeSession(
    request: Request,
    auth: TAuth,
    principal: string,
    authCarrier: AuthInfo,
    isHandlerClosed: () => boolean,
  ): Promise<Response> {
    const isClosed = () => this.closed || isHandlerClosed();
    const parsed = await parseMcpInitializeBody(request, isClosed);
    if (!parsed.ok) return parsed.response;

    this.evictExpired(Date.now());
    if (isClosed()) return mcpSessionJsonRpcError(-32000, 'MCP handler is closed', 503);
    if (this.sessions.size + this.reservedSlots >= this.validated.maxSessions) {
      return mcpSessionJsonRpcError(-32000, 'Too many active MCP sessions', 503);
    }
    this.reservedSlots += 1;
    let slotReleased = false;
    const releaseSlot = (): void => {
      if (slotReleased) return;
      slotReleased = true;
      this.reservedSlots -= 1;
    };

    let server: McpServer | undefined;
    let transport: WebStandardStreamableHTTPServerTransport | undefined;
    let handle: InitializingHandle | undefined;
    let promoted: McpHttpSession | undefined;
    try {
      const builtServer = this.buildServer(auth);
      server = builtServer;
      const served = servedMcpCatalog(builtServer);
      const createdTransport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        keepAliveMs: this.keepAliveMs,
        onsessioninitialized: (sessionId) => {
          if (isClosed()) return;
          const now = Date.now();
          const session: McpHttpSession = {
            id: sessionId,
            principal,
            server: builtServer,
            transport: createdTransport,
            served,
            lastActivityAt: now,
            inFlightPosts: 1,
            tearingDown: false,
          };
          promoted = session;
          this.sessions.set(sessionId, session);
          releaseSlot();
          this.rescheduleSweep(now);
        },
        onsessionclosed: () => {
          if (promoted) return this.teardownSession(promoted);
        },
      });
      transport = createdTransport;
      createdTransport.onclose = () => {
        if (promoted) void this.teardownSession(promoted);
      };
      handle = { server: builtServer, transport: createdTransport };
      this.initializingHandles.add(handle);

      await builtServer.connect(createdTransport);
      if (isClosed()) {
        this.initializingHandles.delete(handle);
        if (promoted) await this.teardownSession(promoted);
        else await this.closePair(builtServer, createdTransport);
        releaseSlot();
        return mcpSessionJsonRpcError(-32000, 'MCP handler is closed', 503);
      }

      const response = await createdTransport.handleRequest(request, {
        parsedBody: parsed.parsedBody,
        authInfo: authCarrier,
      });
      this.initializingHandles.delete(handle);

      if (isClosed()) {
        if (promoted) await this.teardownSession(promoted);
        else await this.closePair(builtServer, createdTransport);
        releaseSlot();
        return mcpSessionJsonRpcError(-32000, 'MCP handler is closed', 503);
      }

      const active = promoted;
      if (!response.ok || !active) {
        if (active) await this.teardownSession(active);
        else await this.closePair(builtServer, createdTransport);
        releaseSlot();
        return response;
      }

      let initPostReleased = false;
      const releaseInitPost = (): void => {
        if (initPostReleased) return;
        initPostReleased = true;
        active.inFlightPosts -= 1;
        active.lastActivityAt = Date.now();
        if (!active.tearingDown) this.rescheduleSweep(active.lastActivityAt);
      };
      const answered = this.attachCatalogHeader(response, active.served);
      return wrapMcpSseStream(answered, { onEnd: releaseInitPost });
    } catch (error) {
      if (handle) this.initializingHandles.delete(handle);
      if (promoted) await this.teardownSession(promoted);
      else if (server && transport) await this.closePair(server, transport);
      else if (server) await this.trackTeardown(server.close().catch(() => undefined));
      releaseSlot();
      throw error;
    }
  }

  async handleRequest(
    request: Request,
    auth: TAuth,
    resolveClientId: (principal: string) => string,
    isHandlerClosed: () => boolean,
  ): Promise<Response> {
    this.evictExpired(Date.now());
    if (this.closed || isHandlerClosed()) {
      return mcpSessionJsonRpcError(-32000, 'MCP handler is closed', 503);
    }
    const principal = this.validated.principal(auth);
    if (typeof principal !== 'string' || principal.trim().length === 0) {
      return mcpSessionJsonRpcError(-32001, 'Invalid session principal', 403);
    }
    if (
      request.method !== 'POST' &&
      request.method !== 'GET' &&
      request.method !== 'DELETE'
    ) {
      return mcpSessionJsonRpcError(-32000, 'Method not allowed.', 405, {
        Allow: 'GET, POST, DELETE',
      });
    }
    const authCarrier: AuthInfo = {
      token: '',
      clientId: resolveClientId(principal),
      scopes: [],
    };
    const sessionIdHeader = request.headers.get('mcp-session-id');
    if (sessionIdHeader !== null) {
      return this.handleExistingSession(request, sessionIdHeader, principal, authCarrier);
    }
    if (request.method !== 'POST') {
      return mcpSessionJsonRpcError(
        -32000,
        'Bad Request: Mcp-Session-Id header is required',
        400,
      );
    }
    return this.handleInitializeSession(
      request,
      auth,
      principal,
      authCarrier,
      isHandlerClosed,
    );
  }

  async close(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      this.clearSweepTimer();
      const activeSessions = [...this.sessions.values()];
      const pendingHandles = [...this.initializingHandles];
      this.initializingHandles.clear();
      for (const session of activeSessions) {
        void this.teardownSession(session);
      }
      for (const pending of pendingHandles) {
        void this.closePair(pending.server, pending.transport);
      }
    }
    while (this.activeTeardowns.size > 0) {
      await Promise.all([...this.activeTeardowns]);
    }
  }
}

/**
 * Bounded in-memory Streamable HTTP session manager built on `@modelcontextprotocol/server`'s
 * `WebStandardStreamableHTTPServerTransport`. Exists solely to carry per-session MCP server state
 * (such as lazy tool discovery and `notifications/tools/list_changed` over `GET` SSE) when a
 * caller explicitly opts into `createMcpHandler({ sessions })`.
 */
export function createMcpHttpSessionRuntime<TAuth>(options: {
  readonly sessions: McpHttpSessionConfig<TAuth>;
  readonly keepAliveMs: number;
  readonly buildServer: (auth: TAuth) => McpServer;
  readonly attachCatalogHeader: (
    response: Response,
    served: McpCatalogStamp | undefined,
  ) => Response;
}): McpHttpSessionRuntime<TAuth> {
  return new McpHttpSessionStore(options);
}
