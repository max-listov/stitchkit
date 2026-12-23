/**
 * Who a Telegram Mini App request is from, proved rather than believed.
 *
 * A Mini App hands its backend an `initData` string. Telegram signs it with a
 * key derived from the bot token, so a backend that checks the signature knows
 * the user; a backend that reads `initDataUnsafe` and trusts it has an open
 * door — the string is fully client-controlled, and the name Telegram gave that
 * field is the whole warning.
 *
 * Three consuming applications wrote this check independently. Two of the three
 * files agree closely enough to have shared an ancestor, and the third had
 * drifted: the algorithm is short, published, and easy to get *almost* right.
 * Almost right is the failure mode worth removing — a comparison that returns
 * early on the first differing byte, an expiry checked before the signature, a
 * `user` field read out of the string before anything proved it was ours.
 *
 * **This verifies; it does not phrase and it does not decide.** What a rejected
 * request should answer, whether an expired one may re-authenticate, which
 * fields a session keeps — those belong to the application. What the core owes
 * is the distinction between *authentic* and *not*, and the reason when not.
 *
 * Not a domain model (→ ADR 0002): "Telegram signed this string" is a fact
 * about a transport, the same kind of fact as a bearer token being well-formed.
 */

import { setOwnMember } from '../internal/own-member';
import { secretsEqual } from '../internal/secret-equal';
import { hmacSha256, toHex } from './crypto';
import { parseTelegramUser, type TelegramUser } from './user';

const encoder = new TextEncoder();

export interface TelegramInitData {
  /** Absent when the Mini App was opened somewhere Telegram sends no user. */
  user?: TelegramUser;
  /** Whose chat the Mini App was opened from, when Telegram named one. */
  receiver?: TelegramUser;
  /** When Telegram signed this string. */
  authDate: Date;
  /** How old the signature was at verification time. */
  ageSeconds: number;
  queryId?: string;
  startParam?: string;
  chatType?: string;
  chatInstance?: string;
  /**
   * Every signed pair exactly as Telegram sent it, `hash` excluded.
   *
   * Telegram adds fields without warning, and a caller that needs one this
   * release has never heard of should not have to wait for a release to read
   * it. Everything here was covered by the signature.
   */
  raw: Readonly<Record<string, string>>;
}

/**
 * Why a string was not accepted.
 *
 * `signature-mismatch` is the only one that means someone tampered; the others
 * are shapes a legitimate client can produce, and an application may well
 * answer them differently — an expired string is a re-open, a malformed one is
 * a bug report.
 */
export type TelegramInitDataRefusal =
  | 'missing-hash'
  | 'signature-mismatch'
  | 'malformed'
  | 'expired';

export type TelegramInitDataVerification =
  | { readonly valid: true; readonly data: TelegramInitData }
  | {
      readonly valid: false;
      readonly reason: TelegramInitDataRefusal;
      /** Present on `expired`, where the number is the point of the refusal. */
      readonly ageSeconds?: number;
    };

export interface VerifyTelegramInitDataOptions {
  /** The raw query-string Telegram handed the Mini App. */
  initData: string;
  /** The bot the Mini App belongs to. Never leaves this function. */
  botToken: string;
  /**
   * Refuse a signature older than this many seconds. Default `86400` (one day).
   *
   * A signed string stays valid forever unless something bounds it, so a
   * captured one would be a permanent credential; there is no unbounded mode.
   * Set the lifetime your session is worth — shorter for a sign-in exchange,
   * longer for a Mini App that stays open for days.
   */
  maxAgeSeconds?: number;
  /** Epoch milliseconds, for a caller that owns its own clock. */
  now?: () => number;
}

/** How old a signed `initData` may be when `maxAgeSeconds` is not given: one day. */
const DEFAULT_INIT_DATA_MAX_AGE_SECONDS = 86_400;

function optionalUser(
  raw: Record<string, string>,
  key: string,
): TelegramUser | undefined {
  const encoded = raw[key];
  if (encoded === undefined) return undefined;
  const user = parseTelegramUser(JSON.parse(encoded));
  if (user === undefined) throw new TypeError(`initData ${key} is not a Telegram user`);
  return user;
}

/**
 * Verify one `initData` string and report what it says.
 *
 * Never throws for anything a client can send: a string that fails is a
 * refusal with a reason, because the caller has to answer the request either
 * way and an exception for the ordinary case turns every handler into a
 * `try`/`catch`. A missing bot token is not that case — it is this process
 * being configured wrong, and it throws.
 */
export async function verifyTelegramInitData(
  options: VerifyTelegramInitDataOptions,
): Promise<TelegramInitDataVerification> {
  if (!options.botToken) throw new TypeError('botToken is required to verify initData');
  if (
    options.maxAgeSeconds !== undefined &&
    (!Number.isFinite(options.maxAgeSeconds) || options.maxAgeSeconds < 0)
  ) {
    throw new TypeError('maxAgeSeconds must be a non-negative finite number');
  }

  const params = new URLSearchParams(options.initData);
  const hash = params.get('hash');
  if (!hash) return { valid: false, reason: 'missing-hash' };

  const signed: Record<string, string> = {};
  for (const [key, value] of params) {
    if (key === 'hash') continue;
    // Every pair is signed, `__proto__` too: an assignment would drop it from the check.
    setOwnMember(signed, key, value);
  }

  // Telegram's data-check string: every remaining pair, sorted by key, joined
  // by newlines — over the *decoded* values, which is why the pairs are read
  // through URLSearchParams rather than split out of the raw string.
  const dataCheckString = Object.keys(signed)
    .sort()
    .map((key) => `${key}=${signed[key]}`)
    .join('\n');

  const secretKey = await hmacSha256(encoder.encode('WebAppData'), options.botToken);
  const expected = toHex(await hmacSha256(secretKey, dataCheckString));
  // The signature is checked before anything else is believed. An expiry read
  // out of an unsigned string is a number the sender chose.
  if (!secretsEqual(expected, hash.toLowerCase())) {
    return { valid: false, reason: 'signature-mismatch' };
  }

  const authDateSeconds = Number(signed.auth_date);
  if (!Number.isSafeInteger(authDateSeconds) || authDateSeconds <= 0) {
    return { valid: false, reason: 'malformed' };
  }
  const nowMs = options.now?.() ?? Date.now();
  const ageSeconds = Math.floor(nowMs / 1000) - authDateSeconds;
  const maxAgeSeconds = options.maxAgeSeconds ?? DEFAULT_INIT_DATA_MAX_AGE_SECONDS;
  if (ageSeconds > maxAgeSeconds) {
    return { valid: false, reason: 'expired', ageSeconds };
  }

  let user: TelegramUser | undefined;
  let receiver: TelegramUser | undefined;
  try {
    user = optionalUser(signed, 'user');
    receiver = optionalUser(signed, 'receiver');
  } catch {
    // Authentic and still unreadable: Telegram signed a `user` payload this
    // version cannot parse. That is a different fact from a forged string and
    // gets a different name, so a caller can tell a client bug from an attack.
    return { valid: false, reason: 'malformed' };
  }

  return {
    valid: true,
    data: {
      ...(user !== undefined && { user }),
      ...(receiver !== undefined && { receiver }),
      authDate: new Date(authDateSeconds * 1000),
      ageSeconds,
      ...(signed.query_id !== undefined && { queryId: signed.query_id }),
      ...(signed.start_param !== undefined && { startParam: signed.start_param }),
      ...(signed.chat_type !== undefined && { chatType: signed.chat_type }),
      ...(signed.chat_instance !== undefined && { chatInstance: signed.chat_instance }),
      raw: Object.freeze({ ...signed }),
    },
  };
}
