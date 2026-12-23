/**
 * The programs that may call a local service: who they are, what each may do and what waits for
 * the owner.
 *
 * A program connects once and gets a key. Its policy is whatever the application's schema says; the
 * store knows one thing about it — whether another policy allows more. A policy that allows more
 * waits for the owner, one that does not takes effect at once.
 */
import { randomUUID } from 'node:crypto';
import { assertTimerMs } from '../internal/deadline';
import { assertPositiveSafeInteger } from '../internal/positive-integer';
import { definePrefixedApiKey } from '../server/security/opaque-tokens';
import { createChangeSignal } from './change-signal';
import { waitForChange } from './change-wait';
import {
  type LocalClient,
  LocalClientNameSchema,
  type LocalClientRequest,
  type LocalClientStore,
  type LocalClientStoreConfig,
} from './clients-contract';
import { clientRows, refusal, requestRows, storedPolicy } from './clients-table';
import { assertLocalServiceTables, atomically } from './database';

const DEFAULT_REQUEST_TTL_MS = 60 * 60_000;
const DEFAULT_MAX_CLIENTS = 200;
/** A client that calls often is written down once a minute, not on every call. */
const LAST_USED_STEP_MS = 60_000;

/** The credential of `Authorization: Bearer …`; the scheme is case-insensitive (RFC 9110). */
function bearerOf(request: Request): string {
  const value = request.headers.get('authorization') ?? '';
  return /^bearer /i.test(value) ? value.slice('bearer '.length).trim() : '';
}

/** The configuration with its defaults, refused when it cannot work. */
function settingsOf<TPolicy>(config: LocalClientStoreConfig<TPolicy>) {
  assertPositiveSafeInteger('createLocalClientStore requestTtlMs', config.requestTtlMs);
  assertPositiveSafeInteger('createLocalClientStore maxClients', config.maxClients);
  const defaults = storedPolicy(
    config.policySchema,
    'defaults',
    JSON.stringify(config.policySchema.parse(config.defaults)),
  );
  if (config.widens(defaults, defaults) !== false) {
    throw new TypeError(
      '[stitchkit] createLocalClientStore: widens(policy, policy) must be false — a policy never allows more than itself',
    );
  }
  return {
    defaults,
    requestTtlMs: config.requestTtlMs ?? DEFAULT_REQUEST_TTL_MS,
    maxClients: config.maxClients ?? DEFAULT_MAX_CLIENTS,
    now: config.now ?? Date.now,
  };
}

/**
 * Clients, their policies and the requests that wait for the owner, in the application's database.
 */
export function createLocalClientStore<TPolicy>(
  config: LocalClientStoreConfig<TPolicy>,
): LocalClientStore<TPolicy> {
  const { db, policySchema, widens } = config;
  const { defaults, requestTtlMs, maxClients, now } = settingsOf(config);
  const keys = definePrefixedApiKey({ prefix: config.keyPrefix });
  assertLocalServiceTables('createLocalClientStore', db);
  const signal = createChangeSignal('local clients', config.logger);
  const clients = clientRows(db, policySchema);
  const requests = requestRows(db, policySchema, clients.get);

  /** One atomic change, told to the listeners once it is written. */
  function change<T>(step: () => T): T {
    const value = atomically(db, step);
    signal.changed();
    return value;
  }

  /** A client that may still be changed. */
  function live(clientId: string): LocalClient<TPolicy> {
    const client = clients.get(clientId);
    if (client.revokedAt !== null)
      throw refusal('CLIENT_REVOKED', 'This client is revoked');
    return client;
  }

  /** The request a wider policy becomes, or `null` when the policy took effect at once. */
  function ask(
    client: LocalClient<TPolicy>,
    policy: TPolicy,
  ): LocalClientRequest<TPolicy> | null {
    const at = now();
    requests.expire(at);
    requests.closeWaiting(client.id, 'replaced', at);
    if (widens(client.policy, policy) === false) {
      clients.setPolicy(client.id, policy);
      return null;
    }
    const id = randomUUID();
    requests.insert({
      id,
      clientId: client.id,
      policy,
      at,
      expiresAt: at + requestTtlMs,
    });
    return requests.get(id);
  }

  function decide(
    requestId: string,
    state: 'accepted' | 'denied',
  ): LocalClientRequest<TPolicy> {
    const { was, request } = change(() => {
      requests.expire(now());
      const found = requests.get(requestId);
      // Answered, not thrown: a throw here would undo the expiry that was just written.
      if (found.state !== 'waiting') return { was: found.state, request: found };
      if (state === 'accepted') clients.setPolicy(found.client.id, found.policy);
      requests.settle(requestId, state, now());
      return { was: found.state, request: requests.get(requestId) };
    });
    if (was !== 'waiting')
      throw refusal('CLIENT_REQUEST_CLOSED', `This request is already ${was}`);
    return request;
  }

  function request(requestId: string): LocalClientRequest<TPolicy> {
    requests.expire(now());
    return requests.get(requestId);
  }

  // A policy the schema no longer reads is found when the service starts, not in a client's call.
  clients.list('include');

  return {
    connect(input) {
      const name = LocalClientNameSchema.parse(input.name);
      const asked =
        input.policy === undefined ? undefined : policySchema.parse(input.policy);
      const key = keys.generate();
      const id = randomUUID();
      return change(() => {
        if (clients.count() >= maxClients) {
          throw refusal(
            'CLIENTS_FULL',
            `This service already has ${maxClients} clients; revoke one first`,
          );
        }
        clients.insert({
          id,
          name,
          keyHash: key.hash,
          keyPreview: key.preview,
          policy: defaults,
          at: now(),
        });
        const waits = asked === undefined ? null : ask(clients.get(id), asked);
        return { client: clients.get(id), key: key.raw, request: waits };
      });
    },

    authenticate(from) {
      const key = typeof from === 'string' ? from : bearerOf(from);
      const client = keys.isWellFormed(key)
        ? clients.byKeyHash(keys.hash(key))
        : undefined;
      if (!client)
        throw refusal('CLIENT_KEY_UNKNOWN', 'This key belongs to no client here');
      if (client.revokedAt !== null)
        throw refusal('CLIENT_KEY_REVOKED', 'The owner revoked this client');
      const at = now();
      if (client.lastUsedAt !== null && at - client.lastUsedAt < LAST_USED_STEP_MS)
        return client;
      clients.setLastUsed(client.id, at);
      return { ...client, lastUsedAt: at };
    },

    requestPolicy(clientId, policy) {
      const asked = policySchema.parse(policy);
      return change(() => ask(live(clientId), asked));
    },

    accept: (requestId) => decide(requestId, 'accepted'),
    deny: (requestId) => decide(requestId, 'denied'),

    setPolicy(clientId, policy) {
      const next = policySchema.parse(policy);
      return change(() => {
        clients.setPolicy(live(clientId).id, next);
        return clients.get(clientId);
      });
    },

    rename(clientId, name) {
      const next = LocalClientNameSchema.parse(name);
      return change(() => {
        clients.setName(live(clientId).id, next);
        return clients.get(clientId);
      });
    },

    revoke: (clientId) =>
      change(() => {
        const found = clients.get(clientId);
        if (found.revokedAt !== null) return found;
        const at = now();
        requests.expire(at);
        requests.closeWaiting(clientId, 'revoked', at);
        clients.setRevoked(clientId, at);
        const revoked = clients.get(clientId);
        // The limit counts clients that can call; as many revoked ones are kept for their names.
        clients.dropRevoked(maxClients);
        return revoked;
      }),

    get: clients.get,
    list: (options = {}) => clients.list(options.revoked ?? 'omit'),
    request,
    waiting() {
      requests.expire(now());
      return requests.waiting();
    },

    async waitForDecision(requestId, options) {
      assertTimerMs('waitForDecision timeoutMs', options.timeoutMs, {
        min: 0,
        absent: 'refused',
      });
      const { expiresAt } = request(requestId);
      return waitForChange({
        read: () => request(requestId),
        done: (waited) => waited.state !== 'waiting',
        onChange: signal.onChange,
        // Nothing is written when a request runs out, so the wait ends at that moment itself.
        timeoutMs: Math.min(options.timeoutMs, Math.max(0, expiresAt - now())),
        ...(options.signal && { signal: options.signal }),
      });
    },

    onChange: signal.onChange,
  };
}
