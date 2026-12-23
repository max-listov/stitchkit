/** The shapes of a local service's clients: what they are, what they ask for and what a store does. */
import { z } from 'zod';
import type { StitchErrorCode } from '../contract/errors';
import type { StitchLogger } from '../internal/logger';
import type { SqliteDatabase } from '../internal/sqlite';

/** The name a program gives itself: what the owner reads, never what identifies it. */
export const LocalClientNameSchema = z.string().trim().min(1).max(120);

/** Why the client store refused a call; the `code` of the `AppError` it throws. */
export type LocalClientErrorCode = Extract<
  StitchErrorCode,
  | 'CLIENT_KEY_UNKNOWN'
  | 'CLIENT_KEY_REVOKED'
  | 'CLIENT_REVOKED'
  | 'CLIENT_NOT_FOUND'
  | 'CLIENTS_FULL'
  | 'CLIENT_REQUEST_NOT_FOUND'
  | 'CLIENT_REQUEST_CLOSED'
>;

/** One connected program. Times are milliseconds since the epoch. */
export interface LocalClient<TPolicy> {
  /** Stays the same for the life of the client; the name may change. */
  readonly id: string;
  readonly name: string;
  /** The first characters of its key, to tell two clients of one name apart. */
  readonly keyPreview: string;
  readonly policy: TPolicy;
  readonly createdAt: number;
  /** When it last called, to the minute. `null` before its first call. */
  readonly lastUsedAt: number | null;
  readonly revokedAt: number | null;
}

/**
 * Where a request stands. `replaced`: the client asked for something else before the owner
 * answered; `revoked`: the client was revoked while it waited.
 */
export const LocalClientRequestStateSchema = z.enum([
  'waiting',
  'accepted',
  'denied',
  'expired',
  'replaced',
  'revoked',
]);

/** Where a request for a wider policy stands. */
export type LocalClientRequestState = z.infer<typeof LocalClientRequestStateSchema>;

/** A client's request for a policy that allows more than the one it has. */
export interface LocalClientRequest<TPolicy> {
  readonly id: string;
  readonly client: LocalClient<TPolicy>;
  /** What the client gets when the owner accepts; `client.policy` is what it has now. */
  readonly policy: TPolicy;
  readonly state: LocalClientRequestState;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly decidedAt: number | null;
}

/** Configuration for {@link createLocalClientStore}. */
export interface LocalClientStoreConfig<TPolicy> {
  /** The application's database, with `LOCAL_SERVICE_MIGRATIONS` applied. */
  readonly db: SqliteDatabase;
  /** What a client may do, as the application declares it. Stored as JSON and read back by it. */
  readonly policySchema: z.ZodType<TPolicy>;
  /** The policy every new client starts with, without asking the owner. */
  readonly defaults: TPolicy;
  /** `true` when `next` allows anything that `current` does not. Such a policy needs the owner. */
  readonly widens: (current: TPolicy, next: TPolicy) => boolean;
  /** How every key begins, for example `'home_'`. 2–32 letters, digits, `_` or `-`. */
  readonly keyPrefix: string;
  /** How long a request waits for the owner. Default one hour. */
  readonly requestTtlMs?: number;
  /** Clients that are not revoked; one more is refused with `CLIENTS_FULL`. Default 200. */
  readonly maxClients?: number;
  readonly logger?: StitchLogger;
  readonly now?: () => number;
}

/** What a program gets when it connects. */
export interface LocalClientConnection<TPolicy> {
  readonly client: LocalClient<TPolicy>;
  /** The key, shown this once: the database holds only its hash. */
  readonly key: string;
  /** The request that waits for the owner, when it asked for more than the defaults. */
  readonly request: LocalClientRequest<TPolicy> | null;
}

/** Clients of a local service, returned by {@link createLocalClientStore}. */
export interface LocalClientStore<TPolicy> {
  /** Registers a program with the default policy. A wider `policy` becomes a request. */
  connect(input: { name: string; policy?: TPolicy }): LocalClientConnection<TPolicy>;
  /**
   * The client that holds the key: a request's `Authorization: Bearer …`, or the key itself.
   * Refuses with `401`: `CLIENT_KEY_UNKNOWN` or `CLIENT_KEY_REVOKED`.
   */
  authenticate(from: Request | string): LocalClient<TPolicy>;
  /**
   * The client asks for another policy. One that allows nothing more takes effect at once and
   * answers `null`; a wider one waits for the owner and replaces a request that already waits.
   */
  requestPolicy(clientId: string, policy: TPolicy): LocalClientRequest<TPolicy> | null;
  /** The owner's answer: yes. The client has the requested policy from now on. */
  accept(requestId: string): LocalClientRequest<TPolicy>;
  /** The owner's answer: no. The client keeps the policy it has. */
  deny(requestId: string): LocalClientRequest<TPolicy>;
  /** The owner sets a policy without a request. Never offer this call to a client. */
  setPolicy(clientId: string, policy: TPolicy): LocalClient<TPolicy>;
  rename(clientId: string, name: string): LocalClient<TPolicy>;
  /** Ends the client: its key stops working and what it asked for is closed. */
  revoke(clientId: string): LocalClient<TPolicy>;
  get(clientId: string): LocalClient<TPolicy>;
  /** Clients that can call, the newest first; `revoked: 'include'` adds the revoked ones. */
  list(options?: { revoked?: 'include' | 'omit' }): readonly LocalClient<TPolicy>[];
  request(requestId: string): LocalClientRequest<TPolicy>;
  /** Requests that wait for the owner, the oldest first. */
  waiting(): readonly LocalClientRequest<TPolicy>[];
  /** Waits until the request is decided or `timeoutMs` is over, then answers with it. */
  waitForDecision(
    requestId: string,
    options: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<LocalClientRequest<TPolicy>>;
  /** Calls `listener` after any client or request changed. Returns the way to stop. */
  onChange(listener: () => void): () => void;
}
