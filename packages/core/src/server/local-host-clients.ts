/**
 * Per-client identity, targeted delivery, and departure lifecycle for a
 * multi-window local desktop host built on `createLocalHostGuard`,
 * `createSocketIOServer`, and `bindRealtimeServer` (→ ADR 0008, ADR 0079, ADR 0303).
 *
 * Strictly peer-free (zero runtime imports of `socket.io`) and runtime-neutral
 * across Bun (`stitchkit/server`) and Node (`stitchkit/node`).
 */
import { z } from 'zod';
import type { StitchLogger } from '../internal/logger';
import { assertPositiveSafeInteger } from '../internal/positive-integer';
import { isRecord } from '../internal/typed';
import type {
  RealtimeEmitArguments,
  RealtimeEventArguments,
  RealtimeEventRegistry,
} from '../realtime/contract';
import type { LocalHostGuard } from './local-host';
import { DEFAULT_CORS_ALLOW_HEADERS } from './middleware/cors';
import type { RealtimeServer, RealtimeServerConnection } from './realtime';
import type { SocketIOHandshakeConfig } from './socket-io-config';

/** Default HTTP header carrying a connected window's Socket.IO client id for `callerFromRequest`. */
export const DEFAULT_LOCAL_HOST_CLIENT_ID_HEADER = 'x-stitchkit-client';

const DEFAULT_MAX_CLIENTS = 64;
const RFC9110_HEADER_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** Immutable identity of one connected local-host client window. */
export interface HostClient<TLabel> {
  readonly client: string;
  readonly label: TLabel;
}

/** Socket handshake identity stored in `socket.data` by `LocalHostClientsSetup.handshake`. */
export interface LocalHostClientData<TLabel> {
  readonly localHost?: true;
  readonly label: TLabel;
}

/** Configuration for {@link createLocalHostClients}. */
export interface LocalHostClientsConfig<TLabel> {
  /** Zod schema validating the client's self-identifying `label` in the Socket.IO handshake. */
  readonly labelSchema: z.ZodType<TLabel>;
  /**
   * Optional `createLocalHostGuard` whose constant-time secret check and CORS
   * origin allow-list are composed into `handshake`, `cors`, and `callerFromRequest`.
   */
  readonly guard?: LocalHostGuard;
  /**
   * HTTP header name carrying a connected client's `client` id (read from
   * `realtimeClient.id`). Default `'x-stitchkit-client'`.
   */
  readonly clientIdHeader?: string;
  /** Maximum concurrently tracked clients before new connections are closed. Default `64`. */
  readonly maxClients?: number;
  /** Invoked when a validated client connects and joins the live registry. */
  readonly onClientConnected?: (caller: HostClient<TLabel>) => void | Promise<void>;
  /** Invoked when any single connected client disconnects (after removal from the registry). */
  readonly onClientGone?: (caller: HostClient<TLabel>) => void | Promise<void>;
  /** Invoked strictly when the last connected client disconnects (`1 → 0`), after `onClientGone`. */
  readonly onLastClientGone?: (lastCaller: HostClient<TLabel>) => void | Promise<void>;
  /** Optional structured logger for isolated hook/handler failures and rejected connections. */
  readonly logger?: StitchLogger;
}

/** Attached per-client registry, event router, and targeted sender bound to one `RealtimeServer`. */
export interface LocalHostClients<
  TServerToClient extends RealtimeEventRegistry,
  TClientToServer extends RealtimeEventRegistry,
  TLabel,
> {
  /**
   * Register a handler for a `clientToServer` event across every current and
   * future connected client. `caller` is passed first so variadic event
   * arguments and any trailing `ack` callback stay cleanly typed without casts.
   */
  on<TEvent extends keyof TClientToServer & string>(
    event: TEvent,
    handler: (
      caller: HostClient<TLabel>,
      ...args: RealtimeEventArguments<TClientToServer[TEvent]>
    ) => void | Promise<void>,
  ): () => void;
  /**
   * Emit a `serverToClient` event directly to one connected client's own
   * socket. Returns `false` without emitting when `client` is unknown or gone.
   */
  sendTo<TEvent extends keyof TServerToClient & string>(
    client: string,
    event: TEvent,
    ...args: RealtimeEmitArguments<TServerToClient[TEvent]>
  ): boolean;
  /** Snapshot of every currently connected client. */
  clients(): readonly HostClient<TLabel>[];
  /** Look up one currently connected client by id. */
  get(client: string): HostClient<TLabel> | undefined;
  /**
   * Resolve a connected client from an HTTP request carrying `clientIdHeader`.
   * Fail-closed: when `guard` is configured, requests failing `guard.check()`
   * return `undefined`; unknown or disconnected ids always return `undefined`.
   *
   * Trust boundary: identifies a window among callers that already hold the
   * shared local-host secret; not cryptographically bound to the TCP stream.
   */
  callerFromRequest(request: Request): HostClient<TLabel> | undefined;
  /**
   * Detach from the realtime server and remove all per-socket listeners
   * without firing `onClientGone` or `onLastClientGone`. Idempotent.
   */
  detach(): void;
}

/** Stateless setup returned by {@link createLocalHostClients} before binding a `RealtimeServer`. */
export interface LocalHostClientsSetup<TLabel> {
  /** Socket.IO `handshake` gate validating `labelSchema` (and `guard.handshake` when provided). */
  readonly handshake: SocketIOHandshakeConfig<unknown, LocalHostClientData<TLabel>>;
  /**
   * CORS config extending `guard.cors` with `clientIdHeader` alongside
   * `DEFAULT_CORS_ALLOW_HEADERS`, or `undefined` when `guard?.cors` is absent.
   */
  readonly cors: { origin: string[]; credentials: false; headers: string } | undefined;
  /** Bind this client registry to one `RealtimeServer`. Refuses a second active `attach()` without `detach()`. */
  attach<
    TServerToClient extends RealtimeEventRegistry,
    TClientToServer extends RealtimeEventRegistry,
  >(
    realtime: RealtimeServer<
      TServerToClient,
      TClientToServer,
      LocalHostClientData<TLabel>
    >,
  ): LocalHostClients<TServerToClient, TClientToServer, TLabel>;
}

function assertHeaderName(header: string): string {
  if (!RFC9110_HEADER_TOKEN.test(header)) {
    throw new TypeError(
      `[stitchkit] createLocalHostClients clientIdHeader "${header}" must be a valid HTTP header token`,
    );
  }
  return header;
}

function buildCors(
  guard: LocalHostGuard | undefined,
  clientIdHeader: string,
): { origin: string[]; credentials: false; headers: string } | undefined {
  if (!guard?.cors) return undefined;
  const existing = DEFAULT_CORS_ALLOW_HEADERS.split(',').map((item) =>
    item.trim().toLowerCase(),
  );
  const headers = existing.includes(clientIdHeader.toLowerCase())
    ? DEFAULT_CORS_ALLOW_HEADERS
    : `${DEFAULT_CORS_ALLOW_HEADERS}, ${clientIdHeader}`;
  return { origin: [...guard.cors.origin], credentials: false, headers };
}

function logIsolatedError(
  logger: StitchLogger | undefined,
  context: string,
  error: unknown,
  meta: Record<string, unknown>,
): void {
  try {
    if (logger) {
      logger.error(context, { ...meta, error });
    } else {
      console.error(`[stitchkit] ${context}`, meta, error);
    }
  } catch {
    // A failing diagnostic sink must never suppress sibling hooks or reject callers.
  }
}

function invokeIsolated(
  fn: () => void | Promise<void>,
  logger: StitchLogger | undefined,
  context: string,
  meta: Record<string, unknown>,
): void {
  try {
    const result = fn();
    if (result !== undefined) {
      void Promise.resolve(result).catch((error) => {
        logIsolatedError(logger, context, error, meta);
      });
    }
  } catch (error) {
    logIsolatedError(logger, context, error, meta);
  }
}

function buildHandshake<TLabel>(
  labelSchema: z.ZodType<TLabel>,
  guard: LocalHostGuard | undefined,
  verifiedLabels: WeakMap<object, { readonly label: TLabel }>,
): SocketIOHandshakeConfig<unknown, LocalHostClientData<TLabel>> {
  // Use `z.unknown()` on the outer Socket.IO schema so `labelSchema` is parsed
  // strictly once inside `verify` (preserving non-idempotent `.transform()`/`.pipe()`).
  if (guard) {
    const authSchema = z.object({ secret: z.string(), label: labelSchema });
    return {
      schema: z.unknown(),
      verify: async (raw, context) => {
        const parsed = authSchema.safeParse(raw);
        if (!parsed.success || !guard.handshake.verify) return null;
        const base = await guard.handshake.verify(
          { secret: parsed.data.secret },
          context,
        );
        if (!base) return null;
        const data: LocalHostClientData<TLabel> = {
          localHost: true,
          label: parsed.data.label,
        };
        verifiedLabels.set(data, { label: parsed.data.label });
        return data;
      },
    };
  }
  const authSchema = z.object({ label: labelSchema });
  return {
    schema: z.unknown(),
    verify: (raw) => {
      const parsed = authSchema.safeParse(raw);
      if (!parsed.success) return null;
      const data: LocalHostClientData<TLabel> = { label: parsed.data.label };
      verifiedLabels.set(data, { label: parsed.data.label });
      return data;
    },
  };
}

interface AttachedEntry<
  TServerToClient extends RealtimeEventRegistry,
  TClientToServer extends RealtimeEventRegistry,
  TLabel,
> {
  readonly caller: HostClient<TLabel>;
  readonly connection: RealtimeServerConnection<
    TServerToClient,
    TClientToServer,
    LocalHostClientData<TLabel>
  >;
  readonly unsubscribes: Set<() => void>;
  readonly onDisconnect: () => void;
  disconnected: boolean;
}

function attachLocalHostClients<
  TServerToClient extends RealtimeEventRegistry,
  TClientToServer extends RealtimeEventRegistry,
  TLabel,
>(
  realtime: RealtimeServer<TServerToClient, TClientToServer, LocalHostClientData<TLabel>>,
  options: {
    readonly config: LocalHostClientsConfig<TLabel>;
    readonly clientIdHeader: string;
    readonly maxClients: number;
    readonly verifiedLabels: WeakMap<object, { readonly label: TLabel }>;
    readonly onDetach: () => void;
  },
): LocalHostClients<TServerToClient, TClientToServer, TLabel> {
  type Entry = AttachedEntry<TServerToClient, TClientToServer, TLabel>;
  type Binder = (
    connection: RealtimeServerConnection<
      TServerToClient,
      TClientToServer,
      LocalHostClientData<TLabel>
    >,
    caller: HostClient<TLabel>,
  ) => () => void;

  interface Registration {
    readonly bind: Binder;
    readonly active: Map<Entry, () => void>;
  }

  const { config, clientIdHeader, maxClients, verifiedLabels, onDetach } = options;
  const entries = new Map<string, Entry>();
  const registrations = new Set<Registration>();
  let detached = false;

  const cleanupEntry = (entry: Entry): void => {
    entry.connection.raw.off('disconnect', entry.onDisconnect);
    for (const registration of registrations) {
      registration.active.delete(entry);
    }
    for (const unsubscribe of [...entry.unsubscribes]) {
      try {
        unsubscribe();
      } catch {
        // Best-effort listener teardown on disconnect/detach.
      }
    }
    entry.unsubscribes.clear();
  };

  const stopConnections = realtime.onConnection((connection) => {
    if (detached || connection.raw.disconnected) return;
    const rawData: unknown = connection.raw.data;
    const verified = isRecord(rawData) ? verifiedLabels.get(rawData) : undefined;
    if (!verified) {
      config.logger?.warn?.(
        '[stitchkit] local host client connection lacked verified handshake provenance; disconnecting',
        { client: connection.raw.id },
      );
      connection.raw.disconnect(true);
      return;
    }
    if (entries.size >= maxClients) {
      config.logger?.warn?.(
        '[stitchkit] local host client limit reached; disconnecting',
        {
          client: connection.raw.id,
          maxClients,
        },
      );
      connection.raw.disconnect(true);
      return;
    }

    const caller: HostClient<TLabel> = Object.freeze({
      client: connection.raw.id,
      label: verified.label,
    });

    const onDisconnect = (): void => {
      if (detached || entry.disconnected) return;
      entry.disconnected = true;
      cleanupEntry(entry);
      entries.delete(caller.client);
      const wasLast = entries.size === 0;
      if (config.onClientGone) {
        invokeIsolated(
          () => config.onClientGone?.(caller),
          config.logger,
          'local host onClientGone hook failed',
          { client: caller.client },
        );
      }
      if (wasLast && !detached && config.onLastClientGone) {
        invokeIsolated(
          () => config.onLastClientGone?.(caller),
          config.logger,
          'local host onLastClientGone hook failed',
          { client: caller.client },
        );
      }
    };

    const entry: Entry = {
      caller,
      connection,
      unsubscribes: new Set(),
      onDisconnect,
      disconnected: false,
    };

    entries.set(caller.client, entry);
    // Attach disconnect and event listeners synchronously before user hooks run.
    connection.raw.on('disconnect', onDisconnect);
    for (const registration of [...registrations]) {
      if (entry.disconnected) break;
      const unsubscribe = registration.bind(connection, caller);
      entry.unsubscribes.add(unsubscribe);
      registration.active.set(entry, unsubscribe);
    }
    if (!entry.disconnected && config.onClientConnected) {
      invokeIsolated(
        () => config.onClientConnected?.(caller),
        config.logger,
        'local host onClientConnected hook failed',
        { client: caller.client },
      );
    }
  });

  return {
    on(event, handler) {
      if (detached) return () => undefined;
      const bind: Binder = (connection, caller) =>
        connection.events.on(event, (...args) => {
          invokeIsolated(
            () => handler(caller, ...args),
            config.logger,
            `local host client event handler "${event}" failed`,
            { client: caller.client, event },
          );
        });
      const registration: Registration = { bind, active: new Map() };
      registrations.add(registration);
      for (const entry of [...entries.values()]) {
        if (entry.disconnected) continue;
        const unsubscribe = bind(entry.connection, entry.caller);
        entry.unsubscribes.add(unsubscribe);
        registration.active.set(entry, unsubscribe);
      }
      return () => {
        registrations.delete(registration);
        for (const [entry, unsubscribe] of [...registration.active.entries()]) {
          entry.unsubscribes.delete(unsubscribe);
          try {
            unsubscribe();
          } catch {
            // Best-effort listener teardown on unsubscribe.
          }
        }
        registration.active.clear();
      };
    },

    sendTo(client, event, ...args) {
      const entry = entries.get(client);
      if (!entry || entry.disconnected) return false;
      return entry.connection.events.emit(event, ...args);
    },

    clients() {
      return [...entries.values()].map((entry) => entry.caller);
    },

    get(client) {
      return entries.get(client)?.caller;
    },

    callerFromRequest(request) {
      if (config.guard && config.guard.check(request) !== undefined) return undefined;
      const clientId = request.headers.get(clientIdHeader)?.trim();
      if (!clientId) return undefined;
      return entries.get(clientId)?.caller;
    },

    detach() {
      if (detached) return;
      detached = true;
      stopConnections();
      for (const entry of [...entries.values()]) {
        entry.disconnected = true;
        cleanupEntry(entry);
      }
      entries.clear();
      for (const registration of registrations) {
        registration.active.clear();
      }
      registrations.clear();
      onDetach();
    },
  };
}

/**
 * Create per-client handshake validation, CORS header extension, and a live
 * client registry for a multi-window local desktop host (ADR 0303).
 */
export function createLocalHostClients<TLabel>(
  config: LocalHostClientsConfig<TLabel>,
): LocalHostClientsSetup<TLabel> {
  const clientIdHeader = assertHeaderName(
    config.clientIdHeader ?? DEFAULT_LOCAL_HOST_CLIENT_ID_HEADER,
  );
  assertPositiveSafeInteger('createLocalHostClients maxClients', config.maxClients);
  const maxClients = config.maxClients ?? DEFAULT_MAX_CLIENTS;
  const verifiedLabels = new WeakMap<object, { readonly label: TLabel }>();
  let attached = false;

  return {
    handshake: buildHandshake(config.labelSchema, config.guard, verifiedLabels),
    cors: buildCors(config.guard, clientIdHeader),
    attach(realtime) {
      if (attached) {
        throw new Error(
          '[stitchkit] createLocalHostClients: already attached; call detach() before attaching again',
        );
      }
      attached = true;
      return attachLocalHostClients(realtime, {
        config,
        clientIdHeader,
        maxClients,
        verifiedLabels,
        onDetach: () => {
          attached = false;
        },
      });
    },
  };
}
