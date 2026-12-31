/**
 * What each program of a local service may do: one table of rights, one request, one question
 * before an action, one way to take a right back and one count.
 *
 * What is not in the table is closed. The store never asks who the caller is: the application knows
 * its programs by their keys and the owner by its own ways.
 */
import { AppError } from '../contract/errors';
import { assertPositiveSafeInteger } from '../internal/positive-integer';
import { createAccessChanges } from './access-changes';
import { createAccessCheck, denial, idsOf } from './access-check';
import type { LocalAccessStore, LocalAccessStoreConfig } from './access-contract';
import type { AccessAbilities } from './access-declaration';
import { createAccessFeed } from './access-feed';
import { createAccessRequests } from './access-requests';
import { accessRequestRows, grantRows, nextEnd } from './access-rows';
import { createRunningUses } from './access-uses';
import { createChangeSignal } from './change-signal';
import { refusal } from './clients-table';
import { assertLocalServiceTables, atomically, SERVICE_INTERRUPTED } from './database';

const DEFAULT_REQUEST_TTL_MS = 7 * 24 * 60 * 60_000;
const DEFAULT_DENIED_FOR_MS = 10 * 60_000;

const interrupted = (): AppError =>
  new AppError(SERVICE_INTERRUPTED, {
    status: 503,
    message: 'The service stops',
    retryable: true,
  });

/** The rights of the programs of a local service, in the application's database. */
export function createLocalAccessStore<TWhere, const TAbilities extends AccessAbilities>(
  config: LocalAccessStoreConfig<TWhere, TAbilities>,
): LocalAccessStore<TWhere, TAbilities> {
  const { db, access, clients, journal } = config;
  assertPositiveSafeInteger('createLocalAccessStore requestTtlMs', config.requestTtlMs);
  assertPositiveSafeInteger('createLocalAccessStore deniedForMs', config.deniedForMs);
  assertLocalServiceTables('createLocalAccessStore', db);
  const requestTtlMs = config.requestTtlMs ?? DEFAULT_REQUEST_TTL_MS;
  const deniedForMs = config.deniedForMs ?? DEFAULT_DENIED_FOR_MS;
  const now = config.now ?? Date.now;
  const signal = createChangeSignal('local access', config.logger);
  const isKnown = (want: { ability: string; action: string }): boolean =>
    access.action(want.ability, want.action) !== undefined;
  const grants = grantRows(db, access.where, isKnown);
  const requests = accessRequestRows(db, access.where);
  const check = createAccessCheck({
    live: (clientIds) => grants.live(now(), clientIds),
    endOf: grants.endOf,
    clients,
    covers: config.covers,
  });
  const uses = createRunningUses<TWhere>((ids) =>
    change(() => {
      for (const id of ids) grants.end(id, 'spent', now());
    }),
  );
  let closed = false;

  /** What goes on stays when any right still allows it, and breaks off otherwise. */
  function recheck(): void {
    for (const use of uses.list()) {
      const basis = check.basisOf(use.holders, use.want, uses.held(use));
      if (typeof basis === 'string') use.abort(check.reasonOf(use));
      else use.basis = basis;
    }
  }
  const changes = createAccessChanges({
    now,
    atomically: (step) => atomically(db, step),
    settle() {
      const at = now();
      grants.expire(at);
      requests.expire(at);
      for (const id of grants.holders()) {
        if (clients.find(id)) continue;
        grants.endOfClient(id, at);
        requests.endOfClient(id, at);
      }
      grants.prune();
      requests.prune();
    },
    nextEnd: () => nextEnd(db),
    tell() {
      recheck();
      feed.changed();
      signal.changed();
    },
  });
  const { change } = changes;

  function live(clientId: string): void {
    if (!clients.find(clientId))
      throw refusal('CLIENT_NOT_FOUND', 'There is no client with this ID');
  }
  const feed = createAccessFeed({
    access,
    journal,
    now,
    grants: (clientIds) => grants.live(now(), clientIds),
    requests: requests.shown,
    isOpen: (holders, grant) =>
      typeof check.basisOf(holders, grant, new Set()) !== 'string',
    isStopped: (clientId) => clients.find(clientId) === undefined,
    stopped: () => denial('ACCESS_REVOKED'),
  });

  const unread = grants.unread(now());
  if (unread > 0)
    config.logger?.warn('local access: rights that the declaration does not read', {
      rights: unread,
    });
  const stopClients = clients.onChange(changes.sweep);
  changes.sweep();

  return {
    use(holders, want) {
      if (closed) throw interrupted();
      const basis = isKnown(want)
        ? check.basisOf(holders, want, uses.held())
        : 'ACCESS_REQUIRED';
      if (typeof basis === 'string') throw denial(basis);
      return uses.begin(holders, want, basis);
    },
    find(holders, want) {
      const basis = isKnown(want) && check.basisOf(holders, want, new Set());
      return typeof basis === 'object' ? basis[0] : undefined;
    },

    ...createAccessRequests({
      ...{ schemas: access.schemas, grants, requests, check, live, change, now },
      ...{ requestTtlMs, deniedForMs, onChange: signal.onChange },
    }),
    revoke(grantId) {
      if (!grants.get(grantId)) throw denial('ACCESS_NOT_FOUND');
      change(() => grants.end(grantId, 'revoked', now()));
    },

    grant(grantId) {
      const found = grants.get(grantId);
      if (!found) throw denial('ACCESS_NOT_FOUND');
      return found;
    },
    state: feed.state,
    overview: () => feed.state(),
    watchOverview: () => feed.open(),
    watch(holders) {
      live(idsOf(holders)[0]);
      return feed.open(holders);
    },

    recheck,
    onChange: signal.onChange,
    close() {
      if (closed) return;
      closed = true;
      stopClients();
      changes.close();
      for (const use of uses.list()) use.abort(interrupted());
      feed.close();
    },
  };
}
