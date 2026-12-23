/**
 * How a program talks to a local service: one call that knows where the socket is, keeps the key
 * and waits while the service starts.
 */
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { type ClientContract, createClients } from '../browser/client';
import type { ClientFetch } from '../browser/transport';
import type { TypedHttpClient } from '../contract/client-types';
import { RegularFileError, readRegularFile } from '../files/regular-file';
import { writeFileAtomic } from '../internal/atomic-file';
import { createBackoff } from '../internal/backoff';
import { assertTimerMs } from '../internal/deadline';
import { errnoOf } from '../internal/errno';
import { assertPositiveSafeInteger } from '../internal/positive-integer';
import { MAX_TIMER_MS, sleep } from '../internal/timers';
import { isRecord } from '../internal/typed';
import { UnixClientTransportError } from '../internal/unix-client-error';
import { withExclusiveLock } from '../internal/with-exclusive-lock';
import { createUnixClientTransport } from '../server/unix-client';

const DEFAULT_START_TIMEOUT_MS = 10_000;
/** Every followed feed holds a connection, so there is room for more than a program needs at once. */
const DEFAULT_MAX_CONNECTIONS = 32;
const RETRY = { minDelayMs: 20, maxDelayMs: 250, jitter: 0.2 };
const OTHERS = 0o077;
const MAX_KEY_BYTES = 1_024;
const BASE_URL = 'http://localhost';

/** The contracts of a service, by the name their client gets. */
export type LocalServiceContracts = Readonly<Record<string, ClientContract>>;

/** One typed client for each contract, by the name it was given. */
export type LocalServiceClients<TContracts extends LocalServiceContracts> = {
  readonly [Name in keyof TContracts]: TypedHttpClient<TContracts[Name]['endpoints']>;
};

/**
 * Configuration for {@link connectLocalService}: with `keyPath` and `register` the program gets a key
 * of its own and keeps it in a file; with `key` it uses the one it was given, and a service that does
 * not know it refuses the calls. `key: null` is for a socket that asks for none, such as the owner's,
 * which the mode of its file guards.
 */
export type LocalServiceConfig<TContracts extends LocalServiceContracts> = {
  /** Absolute path of the service's socket. */
  readonly socketPath: string;
  readonly contracts: TContracts;
  /**
   * What the program says about itself with every request, for example `x-client-session`. A
   * function is asked before each request, for a program that a screen, a voice and a rule share.
   */
  readonly headers?:
    | Readonly<Record<string, string>>
    | (() => Readonly<Record<string, string>>);
  /**
   * How long a call waits for a service that does not answer yet. Default ten seconds. A function
   * decides for each request: a reading may wait, while a lamp that comes on after eight seconds is
   * worse than a refusal. `0` asks once.
   */
  readonly startTimeoutMs?: number | ((request: Request) => number);
  /** Connections open at once; every followed feed holds one. Default 32. */
  readonly maxConnections?: number;
} & (
  | {
      /**
       * Absolute path of the file that holds this program's key, one per program. It is written with
       * mode `0600`; one that others may read is refused.
       */
      readonly keyPath: string;
      /**
       * Asks the service for a key and answers with it. Called when there is no key file, and when the
       * service no longer knows the key. These clients send no key.
       */
      readonly register: (clients: LocalServiceClients<TContracts>) => Promise<string>;
      readonly key?: undefined;
    }
  | {
      readonly key: string | null;
      readonly keyPath?: undefined;
      readonly register?: undefined;
    }
);

/** A program's connection to a local service, returned by {@link connectLocalService}. */
export interface LocalServiceConnection<TContracts extends LocalServiceContracts> {
  readonly clients: LocalServiceClients<TContracts>;
  /**
   * The same connection for a client that is built elsewhere, such as `implementRemote` behind a CLI
   * or an MCP server: it sends the key and waits. The host of the URL does not matter. How long an
   * answer may take is up to that client; a request made without one ends with its own signal.
   */
  readonly fetch: ClientFetch;
  /** Closes every connection; calls under way fail. */
  close(): Promise<void>;
}

/** `0` is a wait too: the service is asked once. */
const assertWait = (ms: number) =>
  assertTimerMs('connectLocalService startTimeoutMs', ms, { min: 0 });

/** The program's key as the file has it, or `undefined` without a file. */
async function readKey(path: string): Promise<string | undefined> {
  let bytes: Uint8Array;
  try {
    bytes = await readRegularFile(path, {
      limit: MAX_KEY_BYTES,
      noFollow: true,
      accept: ({ mode }) => (Number(mode) & OTHERS) === 0,
    });
  } catch (cause) {
    if (errnoOf(cause) === 'ENOENT') return undefined;
    if (!(cause instanceof RegularFileError) || cause.reason !== 'rejected') throw cause;
    throw new Error(
      `[stitchkit] connectLocalService: others may read the key in ${path}. Run chmod 600 on it, or remove it to get a new key.`,
      { cause },
    );
  }
  return new TextDecoder().decode(bytes).trim() || undefined;
}

/** Whether nothing was sent because nobody listens yet. */
const isNotListening = (error: unknown): boolean =>
  UnixClientTransportError.is(error) &&
  error.code === 'UNIX_CONNECT_FAILED' &&
  error.delivery === 'not-dispatched';

async function saysKeyUnknown(response: Response): Promise<boolean> {
  if (response.status !== 401) return false;
  const body: unknown = await response
    .clone()
    .json()
    .catch(() => undefined);
  return (
    isRecord(body) && isRecord(body.error) && body.error.code === 'CLIENT_KEY_UNKNOWN'
  );
}

/** Where a program's key comes from; one that was given to it cannot be renewed. */
interface KeyHolder {
  current(): Promise<string | null>;
  /** Another key than the one the service refused. */
  renew?(refused: string | null): Promise<string>;
}

/** A key the program got for itself and keeps in a file. */
function keyInFile(options: {
  keyPath: string;
  lockTimeoutMs: number;
  register: () => Promise<string>;
}): KeyHolder {
  const { keyPath, register } = options;
  let renewing: Promise<string> | undefined;

  /** A key other than `refused`: from the file when another process has renewed it, or a new one. */
  function renew(refused: string | null): Promise<string> {
    renewing ??= (async () => {
      await mkdir(dirname(keyPath), { recursive: true, mode: 0o700 });
      // Two processes of one program share the file and must not become two clients.
      return withExclusiveLock(
        `${keyPath}.lock`,
        async () => {
          const standing = await readKey(keyPath);
          if (standing !== undefined && standing !== refused) return standing;
          const issued = await register();
          await writeFileAtomic(keyPath, `${issued}\n`, { mode: 0o600 });
          return issued;
        },
        { timeoutMs: options.lockTimeoutMs },
      );
    })().finally(() => {
      renewing = undefined;
    });
    return renewing;
  }
  return { renew, current: async () => (await readKey(keyPath)) ?? renew(null) };
}

/**
 * Connects a program to a local service: gets a key the first time, sends it with every call, and
 * waits while the service starts or restarts. A call that may have reached the service is never
 * sent a second time here.
 */
export async function connectLocalService<const TContracts extends LocalServiceContracts>(
  config: LocalServiceConfig<TContracts>,
): Promise<LocalServiceConnection<TContracts>> {
  const { startTimeoutMs = DEFAULT_START_TIMEOUT_MS, headers: ownHeaders } = config;
  const registrationWaitMs =
    typeof startTimeoutMs === 'number' ? startTimeoutMs : DEFAULT_START_TIMEOUT_MS;
  const waitFor =
    typeof startTimeoutMs === 'function' ? startTimeoutMs : () => startTimeoutMs;
  if (typeof startTimeoutMs === 'number') assertWait(startTimeoutMs);
  assertPositiveSafeInteger('connectLocalService maxConnections', config.maxConnections);
  if (config.keyPath !== undefined && !config.keyPath.startsWith('/'))
    throw new TypeError('connectLocalService: keyPath must be an absolute path');
  const transport = createUnixClientTransport({
    socketPath: config.socketPath,
    responseBodyMode: 'streaming',
    maxConnections: config.maxConnections ?? DEFAULT_MAX_CONNECTIONS,
    // The client ends each call after the `timeout` of its operation. A limit here would cut short
    // an operation that declares a longer one.
    headersTimeoutMs: MAX_TIMER_MS,
  });

  /** Sends one request, again and again only while nobody listens. */
  async function send(
    request: Request,
    body: ArrayBuffer | undefined,
    key: string | null,
    waitMs: number,
  ): Promise<Response> {
    const headers = new Headers(request.headers);
    const own = typeof ownHeaders === 'function' ? ownHeaders() : ownHeaders;
    for (const [name, value] of Object.entries(own ?? {})) headers.set(name, value);
    if (key !== null) headers.set('authorization', `Bearer ${key}`);
    const pause = createBackoff(RETRY);
    assertWait(waitMs);
    const deadline = performance.now() + waitMs;
    for (;;) {
      try {
        return await transport.fetch(request.url, {
          method: request.method,
          headers,
          signal: request.signal,
          redirect: 'error',
          ...(body !== undefined && { body }),
        });
      } catch (error) {
        const wait = pause.next();
        if (!isNotListening(error) || performance.now() + wait > deadline) throw error;
        await sleep(wait, request.signal);
      }
    }
  }

  const read = async (
    input: Parameters<ClientFetch>[0],
    init?: Parameters<ClientFetch>[1],
  ) => {
    const request = new Request(input, init);
    return { request, body: request.body ? await request.arrayBuffer() : undefined };
  };
  const clientsOver = (fetch: ClientFetch): LocalServiceClients<TContracts> =>
    createClients(config.contracts, { baseUrl: BASE_URL, fetch });

  // Without a key there is nothing a call could do, so getting one waits whatever the call may.
  const strangers = clientsOver(async (input, init) => {
    const { request, body } = await read(input, init);
    return send(request, body, null, registrationWaitMs);
  });
  const { key: given } = config;
  const holder: KeyHolder =
    given !== undefined
      ? { current: async () => given }
      : keyInFile({
          keyPath: config.keyPath,
          // The other process may itself be waiting for the service.
          lockTimeoutMs: 2 * (registrationWaitMs || DEFAULT_START_TIMEOUT_MS),
          register: () => config.register(strangers),
        });

  let key: string | null;
  try {
    key = await holder.current();
  } catch (error) {
    await transport.close();
    throw error;
  }

  const fetch: ClientFetch = async (input, init) => {
    const { request, body } = await read(input, init);
    const waitMs = waitFor(request);
    const used = key;
    const response = await send(request, body, used, waitMs);
    if (!holder.renew || !(await saysKeyUnknown(response))) return response;
    // The service has forgotten this client: its database is new. It refused before doing anything.
    await response.body?.cancel();
    key = await holder.renew(used);
    return send(request, body, key, waitMs);
  };
  return { clients: clientsOver(fetch), fetch, close: () => transport.close() };
}
