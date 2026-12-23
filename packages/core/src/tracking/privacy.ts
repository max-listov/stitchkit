/**
 * What tracking must not keep: passwords, sign-in credentials and a Telegram
 * Mini App's signed `initData`. The key stays and the value becomes a marker, so
 * the parameter is still visible; a path, `utm_*`, `ref` and every other
 * navigation or campaign parameter stay byte for byte.
 *
 * Which names and shapes are secrets is the one rule in `internal/secret-shapes`
 * the journal and provider errors use. What is tracking's own lives here: the
 * parameters that are secrets only in context (an OAuth `code` beside `state`,
 * a Telegram login `hash` beside `auth_date`, the Mini App's `tgWebAppData`),
 * a field path such as `token[0]` read by its last name, campaign values
 * decoded and searched again, and assignments that never start inside a path
 * (`/docs/token:abc` stays).
 *
 * The browser applies this before sending, and an application's ingest applies
 * it again on receipt: a direct caller cannot be trusted to have run the client.
 */
import {
  isSecretQueryName,
  maskAuthorizationValues,
  maskKeyShapes,
  maskUrlPasswords,
} from '../internal/secret-shapes';

const MASK = '[masked]';

/** Text past this is cut first: a URL is shorter, and these patterns are not linear. */
const MAX_REDACTED_CHARS = 16_384;

/** The signed launch data; the other Mini App parameters are navigation. */
const TELEGRAM_SIGNED_FIELD = 'tgwebappdata';
/** `code` is a credential beside `state`, and an ordinary promo code alone. */
const OAUTH_FIELDS = new Set(['code', 'state', 'sessionstate']);
/** `hash` signs a Telegram login beside `auth_date`, and is an anchor alone. */
const SIGNED_LOGIN_FIELDS = new Set(['hash']);

const PARAMETER = /([?&#])([^=&#?\s]+)=([^&#\s]*)/g;
const ASSIGNMENT =
  /(^|[^\w?&#/-])("[^"\n]+"|'[^'\n]+'|[\w.$[\]-]+)(\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}]+)/g;

interface SecretContext {
  oauth: boolean;
  signedLogin: boolean;
}

/** The last name of a field path: `&amp;` is how a URL looks after HTML; `token[0]` names `token`. */
function lastFieldName(key: string): string {
  return (
    key
      .replace(/^amp;/, '')
      .split(/[.[\]]/)
      .filter((part) => part !== '' && !/^\d+$/.test(part))
      .at(-1) ?? ''
  );
}

function fieldName(key: string): string {
  return lastFieldName(key)
    .replace(/[-_\s]/g, '')
    .toLowerCase();
}

function isSecretField(key: string, context?: SecretContext): boolean {
  if (isSecretQueryName(lastFieldName(key))) return true;
  const field = fieldName(key);
  if (field === TELEGRAM_SIGNED_FIELD) return true;
  if (context?.oauth && OAUTH_FIELDS.has(field)) return true;
  return Boolean(context?.signedLogin && SIGNED_LOGIN_FIELDS.has(field));
}

function decodeKey(key: string): string {
  try {
    return decodeURIComponent(key.replace(/\+/g, ' '));
  } catch {
    return key;
  }
}

/** Which families of context-dependent secrets the text proves by the parameters it carries. */
function secretContextOf(input: string): SecretContext {
  const names = new Set(
    Array.from(input.matchAll(PARAMETER), (match) =>
      fieldName(decodeKey(match[2] ?? '')),
    ),
  );
  return {
    oauth: names.has('state') && names.has('code'),
    signedLogin: names.has('authdate'),
  };
}

/** Mask secrets in a URL, a query string or free text, cut to 16 KiB. */
export function redactTrackingText(input: string): string {
  const text = input.slice(0, MAX_REDACTED_CHARS);
  const context = secretContextOf(text);
  return maskAuthorizationValues(maskUrlPasswords(maskKeyShapes(text, MASK), MASK), MASK)
    .replace(PARAMETER, (whole, separator: string, key: string, value: string) => {
      try {
        if (isSecretField(decodeKey(key), context)) return `${separator}${key}=${MASK}`;
        // A campaign value may itself be a URL or an assignment. Its encoding stays
        // unless its decoded form really holds a secret.
        const decoded = decodeURIComponent(value.replace(/\+/g, ' '));
        const redacted = redactTrackingText(decoded);
        return redacted === decoded
          ? whole
          : `${separator}${key}=${encodeURIComponent(redacted)}`;
      } catch {
        return whole;
      }
    })
    .replace(ASSIGNMENT, (whole, prefix: string, key: string, assignment: string) =>
      isSecretField(key.replace(/^["']|["']$/g, ''))
        ? `${prefix}${key}${assignment}${MASK}`
        : whole,
    );
}

/**
 * Mask the values of the named parameters wherever they appear in a URL — the
 * click markers an application recognises, whose value identifies one click.
 * Names match exactly, as `URLSearchParams` reads them.
 */
export function maskTrackingParameters(
  input: string,
  names: ReadonlySet<string>,
): string {
  if (names.size === 0) return input;
  return input.replace(PARAMETER, (whole, separator: string, key: string) =>
    names.has(decodeKey(key)) ? `${separator}${key}=${MASK}` : whole,
  );
}

/** The same rule through a value of any shape: a secret key masks whatever it holds. */
export function redactTrackingValue(value: unknown): unknown {
  if (typeof value === 'string') return redactTrackingText(value);
  if (Array.isArray(value)) return value.map(redactTrackingValue);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        isSecretField(key) ? MASK : redactTrackingValue(item),
      ]),
    );
  }
  return value;
}
