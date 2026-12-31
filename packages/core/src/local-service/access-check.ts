/** The question before an action: which right allows it, and why nothing does. */
import type { AppError } from '../contract/errors';
import type { AccessClients, AccessHolders } from './access-contract';
import {
  type AccessErrorCode,
  type AccessGrant,
  type AccessTerm,
  type AccessWant,
  accessErrors,
} from './access-declaration';
import { placeText } from './access-rows';
import type { AccessBasis, RunningUse } from './access-uses';

/** The IDs of the holders, that of the program itself first. */
export const idsOf = (holders: AccessHolders): readonly [string, ...string[]] =>
  typeof holders === 'string' ? [holders] : holders;

/** Questions of one program that wait for the owner. */
export const MAX_WAITING = 20;

const MESSAGES = {
  ACCESS_REQUIRED: 'The owner has not allowed this program to do it',
  ACCESS_OVER_MACHINE: 'The machine this program works on may not do it itself',
  ACCESS_IN_USE: 'This was allowed for one use, and that use goes on',
  ACCESS_REVOKED: 'The owner took this right back',
  ACCESS_EXPIRED: 'The time of this right is over',
  ACCESS_NOT_FOUND: 'There is no right with this ID',
  ACCESS_TERM_PAST: 'The end of this right has already passed',
  ACCESS_REQUESTS_FULL: `${MAX_WAITING} questions of this program wait for the owner`,
} as const satisfies Record<AccessErrorCode, string>;

/** What the store refuses with: a code a program can act on. */
export const denial = (code: AccessErrorCode): AppError =>
  accessErrors.errors[code]({ message: MESSAGES[code] });

/**
 * Whether a right that is there gives at least what is wanted. One use is less than any right that
 * holds for longer than one, whenever that ends.
 */
export const lasts = (given: AccessTerm, wanted: AccessTerm | null): boolean =>
  wanted === null ||
  (wanted.once && !given.once) ||
  (wanted.once === given.once &&
    (given.until === null || (wanted.until !== null && given.until >= wanted.until)));

/** Answers by the rights that hold at the moment of the question. */
export function createAccessCheck<TWhere>(parts: {
  live: (clientIds: readonly string[]) => readonly AccessGrant<TWhere>[];
  endOf: (grantId: string) => string | null;
  clients: AccessClients;
  covers:
    | ((given: AccessWant<TWhere>, wanted: AccessWant<TWhere>) => boolean)
    | undefined;
}) {
  const { clients } = parts;
  const covers =
    parts.covers ??
    ((given: AccessWant<TWhere>, wanted: AccessWant<TWhere>) =>
      placeText(given.where) === placeText(wanted.where));

  /** The rights of these holders for this: the longest first, then in the order of the holders. */
  const covering = (
    ids: readonly string[],
    want: AccessWant<TWhere>,
  ): AccessGrant<TWhere>[] =>
    parts
      .live(ids)
      .filter(
        (grant) =>
          grant.ability === want.ability &&
          grant.action === want.action &&
          covers(grant, want),
      )
      .sort(
        (a, b) =>
          Number(a.once) - Number(b.once) ||
          (b.until ?? Number.MAX_SAFE_INTEGER) - (a.until ?? Number.MAX_SAFE_INTEGER) ||
          ids.indexOf(a.clientId) - ids.indexOf(b.clientId),
      );

  /** The rights that allow it now, or why nothing does. */
  function basisOf(
    holders: AccessHolders,
    want: AccessWant<TWhere>,
    held: ReadonlySet<string>,
  ): AccessBasis<TWhere> | AccessErrorCode {
    const pick = (from: readonly string[], missing: AccessErrorCode) => {
      const found = covering(from, want);
      return (
        found.find((grant) => !held.has(grant.id)) ??
        (found.length > 0 ? 'ACCESS_IN_USE' : missing)
      );
    };
    const ids = idsOf(holders);
    const client = clients.find(ids[0]);
    if (!client) return 'ACCESS_REQUIRED';
    const own = pick(ids, 'ACCESS_REQUIRED');
    if (typeof own === 'string') return own;
    if (client.machineId === null) return [own];
    if (!clients.find(client.machineId)) return 'ACCESS_OVER_MACHINE';
    const limit = pick([client.machineId], 'ACCESS_OVER_MACHINE');
    return typeof limit === 'string' ? limit : [own, limit];
  }

  /** Why a use that went on may not go on. */
  function reasonOf(use: RunningUse<TWhere>): AppError {
    const ends = use.basis.map(({ id }) => parts.endOf(id));
    if (ends.includes('expired')) return denial('ACCESS_EXPIRED');
    const isOwnThere =
      ends[0] === null && clients.find(idsOf(use.holders)[0]) !== undefined;
    return denial(
      isOwnThere && use.basis.length > 1 ? 'ACCESS_OVER_MACHINE' : 'ACCESS_REVOKED',
    );
  }

  /** What of it none of the holders has, or not for that long. */
  const missing = (
    holders: AccessHolders,
    wants: readonly AccessWant<TWhere>[],
    term: AccessTerm | null,
  ): AccessWant<TWhere>[] =>
    wants.filter(
      (want) => !covering(idsOf(holders), want).some((grant) => lasts(grant, term)),
    );
  return { basisOf, reasonOf, missing };
}
