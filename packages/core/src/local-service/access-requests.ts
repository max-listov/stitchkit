/** What a program asks for and what the owner gives: the only ways a right comes to be. */
import { randomUUID } from 'node:crypto';
import { assertTimerMs } from '../internal/deadline';
import { canonicalDigest } from '../internal/stable-digest';
import {
  type createAccessCheck,
  denial,
  idsOf,
  lasts,
  MAX_WAITING,
} from './access-check';
import type { LocalAccessStore } from './access-contract';
import type {
  AccessAbilities,
  AccessDeclaration,
  AccessGrant,
  AccessRequest,
  AccessTerm,
  AccessWant,
} from './access-declaration';
import { type accessRequestRows, type grantRows, placeText } from './access-rows';
import { waitForChange } from './change-wait';
import { refusal } from './clients-table';

/** The part of the store that asks, answers and gives. */
export function createAccessRequests<TWhere>(parts: {
  schemas: AccessDeclaration<TWhere, AccessAbilities>['schemas'];
  grants: ReturnType<typeof grantRows<TWhere>>;
  requests: ReturnType<typeof accessRequestRows<TWhere>>;
  check: ReturnType<typeof createAccessCheck<TWhere>>;
  /** Refuses a program that was stopped. */
  live: (clientId: string) => void;
  change: <T>(step: () => T) => T;
  onChange: (listener: () => void) => () => void;
  now: () => number;
  requestTtlMs: number;
  deniedForMs: number;
}): Pick<
  LocalAccessStore<TWhere, AccessAbilities>,
  'ask' | 'request' | 'waitForAnswer' | 'accept' | 'deny' | 'allow' | 'adds'
> {
  const { schemas, grants, requests, check, live, change, now } = parts;
  const { requestTtlMs, deniedForMs } = parts;

  function request(requestId: string): AccessRequest<TWhere> {
    const found = requests.get(requestId);
    if (!found)
      throw refusal('CLIENT_REQUEST_NOT_FOUND', 'There is no request with this ID');
    // It ran out a moment ago, and the timer has not written it down yet.
    return found.state === 'waiting' && found.expiresAt <= now()
      ? { ...found, state: 'expired', decidedAt: found.expiresAt }
      : found;
  }
  /** A request that the owner may still answer. */
  function open(requestId: string): AccessRequest<TWhere> {
    const found = request(requestId);
    if (found.state === 'waiting') return found;
    throw refusal('CLIENT_REQUEST_CLOSED', `This request is already ${found.state}`);
  }
  function termOf(term: AccessTerm): AccessTerm {
    const read = schemas.term.parse({ once: term.once, until: term.until });
    if (read.until !== null && read.until <= now()) throw denial('ACCESS_TERM_PAST');
    return read;
  }
  const put = (
    clientId: string,
    wants: readonly AccessWant<TWhere>[],
    term: AccessTerm,
    said: { reason: string | null; confirmedBy: string | undefined },
  ): AccessGrant<TWhere>[] => {
    const confirmedBy = said.confirmedBy ?? null;
    const { reason } = said;
    return wants.map((want) =>
      grants.put({
        ...{ id: randomUUID(), clientId, want, term, reason, confirmedBy },
        at: now(),
      }),
    );
  };

  return {
    ask(holders, ask) {
      const [clientId] = idsOf(holders);
      live(clientId);
      const wants = schemas.wants.parse([...ask.wants]);
      const reason = schemas.reason.parse(ask.reason);
      const term = ask.term ? termOf(ask.term) : null;
      if (check.missing(holders, wants, term).length === 0) return null;
      const digest = canonicalDigest({ wants: wants.map(placeText).sort(), term });
      const same = requests.same(clientId, digest);
      const last = same && request(same.id);
      if (last?.state === 'waiting') return last;
      if (last?.state === 'denied' && now() < (last.decidedAt ?? 0) + deniedForMs)
        return last;
      const id = randomUUID();
      return change(() => {
        if (requests.waiting(clientId) >= MAX_WAITING)
          throw denial('ACCESS_REQUESTS_FULL');
        const at = now();
        const expiresAt = at + requestTtlMs;
        requests.insert({ id, clientId, digest, wants, reason, term, at, expiresAt });
        return request(id);
      });
    },
    request,
    async waitForAnswer(requestId, options) {
      assertTimerMs('waitForAnswer timeoutMs', options.timeoutMs, {
        min: 0,
        absent: 'refused',
      });
      return waitForChange({
        read: () => request(requestId),
        done: ({ state }) => state !== 'waiting',
        onChange: parts.onChange,
        timeoutMs: options.timeoutMs,
        ...(options.signal && { signal: options.signal }),
      });
    },

    accept(requestId, answer) {
      const asked = open(requestId);
      const term = termOf(answer);
      const wants = answer.wants ? schemas.wants.parse([...answer.wants]) : asked.wants;
      const reason =
        answer.reason === undefined ? asked.reason : schemas.reason.parse(answer.reason);
      return change(() => {
        live(asked.clientId);
        const holder = answer.clientId ?? asked.clientId;
        live(holder);
        const { confirmedBy } = answer;
        const there = grants.live(now(), [holder]);
        /** A yes to a request only adds: a right that gives more stays as it is. */
        const larger = (want: AccessWant<TWhere>) =>
          there.find(
            (grant) =>
              grant.ability === want.ability &&
              grant.action === want.action &&
              placeText(grant.where) === placeText(want.where) &&
              lasts(grant, term) &&
              !lasts(term, grant),
          );
        const given = wants.flatMap(
          (want) => larger(want) ?? put(holder, [want], term, { reason, confirmedBy }),
        );
        const ids = [...new Set(given.map(({ id }) => id))];
        requests.settle(requestId, 'accepted', now(), ids);
        return request(requestId);
      });
    },
    deny(requestId) {
      open(requestId);
      return change(() => {
        requests.settle(requestId, 'denied', now(), []);
        return request(requestId);
      });
    },
    allow(clientId, given) {
      live(clientId);
      const term = termOf(given);
      const wants = schemas.wants.parse([...given.wants]);
      const reason =
        given.reason === undefined ? null : schemas.reason.parse(given.reason);
      const { confirmedBy } = given;
      return change(() => put(clientId, wants, term, { reason, confirmedBy }));
    },
    adds: (clientId, given) => check.missing(clientId, given.wants, given),
  };
}
