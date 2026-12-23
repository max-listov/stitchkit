/**
 * Secrets recognised by their name or their shape, with no list of values to match.
 *
 * A journal line carries secrets nobody named: a request URL with a bot token
 * in its path, a database address with its password, a callback with
 * `?token=` — often another process's, so not in this one's environment. Each
 * shape masks only the secret part, so the line still says which bot, which
 * host, which parameter.
 */

// Any of these appearing as a WHOLE WORD of the key name marks it sensitive.
const SENSITIVE_WORDS = new Set([
  'password',
  'passwords',
  'passwd',
  'passphrase',
  'pwd',
  'secret',
  'secrets',
  'token',
  'tokens',
  'apikey',
  'authorization',
  'bearer',
  'cookie',
  'cookies',
  'credential',
  'credentials',
]);

// Word PAIRS that only read as a secret together — `api` and `key` are harmless
// alone, `apiKey` / `X-Api-Key` are not. `session` alone stays benign so
// `sessionCount` survives, but a session identifier is a bearer secret.
const SENSITIVE_WORD_PAIRS = new Set([
  'apikey',
  'apikeys',
  'accesskey',
  'accesskeys',
  'privatekey',
  'initdata',
  'sessionid',
  'sessionkey',
  'pincode',
  'authheader',
  'authkey',
  'authcode',
  'authdata',
  'otpcode',
]);

// Words that name the secret itself only as the LAST word of a key:
// `signature`, `webhookSignature`, `x-hub-signature-256`, `sentryDsn`, `userPin`,
// `x-auth` hold one, while `signatureVersion`, `jwtExpiresAt`, `otpSentAt`,
// `auth_date` (a Telegram login's timestamp) and `authMethod` describe it.
const SENSITIVE_LAST_WORDS = new Set(['auth', 'signature', 'jwt', 'otp', 'pin', 'dsn']);

// `tokens` beside one of these words counts model tokens (`maxTokens`,
// `usage.total_tokens`), it does not hold credentials.
const TOKEN_COUNT_WORDS = new Set([
  'max',
  'min',
  'input',
  'output',
  'prompt',
  'completion',
  'total',
  'cached',
  'cache',
  'reasoning',
  'count',
  'used',
  'remaining',
  'limit',
  'budget',
]);

// A key written as one lowercase run (`newpassword`, `accesstoken`,
// `xamzsignature` — how a form field or a normalised parameter often looks)
// has no word boundary left; it is a secret when it ends in one of these, or
// starts with `password` (`passwordconfirmation`).
const COMPACT_SECRET_ENDINGS = [
  'password',
  'passwd',
  'passphrase',
  'token',
  'secret',
  'apikey',
  'privatekey',
  'signature',
  'credentials',
];

// The bare key on its own — too ambiguous as a word inside a compound
// (`sessionCount` is a number), unambiguous as the whole name.
const SENSITIVE_EXACT = new Set(['session']);

/**
 * Split a key into lowercase words at camelCase transitions (including
 * acronym runs — `APIKey` → `api`, `key`) and non-alphanumeric separators.
 */
function splitKeyWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 0);
}

/**
 * The default sensitivity test for a key name: word-boundary matching, so a
 * key is masked when a secret term is one of its words — never because a
 * benign word merely CONTAINS one (`tokenizer`, `authorized`, `pinned`) and
 * never only on an exact match (`sessionToken`, `dbPassword` must not leak).
 */
export function isSecretKeyName(key: string): boolean {
  const words = splitKeyWords(key);
  const only = words.length === 1 ? (words[0] ?? '') : undefined;
  if (only !== undefined && SENSITIVE_EXACT.has(only)) return true;
  if (
    only !== undefined &&
    /^[a-z0-9]+$/.test(key) &&
    (only.startsWith('password') ||
      COMPACT_SECRET_ENDINGS.some((end) => only.endsWith(end)))
  ) {
    return true;
  }
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index] ?? '';
    if (word === 'tokens' && words.some((other) => TOKEN_COUNT_WORDS.has(other)))
      continue;
    if (SENSITIVE_WORDS.has(word)) return true;
    const next = words[index + 1];
    if (next !== undefined && SENSITIVE_WORD_PAIRS.has(word + next)) return true;
  }
  // A trailing number is a variant (`signature-256`), not the word that names the value.
  const named = words.filter((word) => !/^\d+$/.test(word));
  return SENSITIVE_LAST_WORDS.has(named.at(-1) ?? '');
}

/** What a masked secret reads as: the one word logs, the Telegram journal and a loaded environment write. */
export const SECRET_MASK = '[redacted]';

/** An environment variable named as a secret: a token, secret, key, password or credential. */
const SECRET_VARIABLE_NAME = /(?:TOKEN|SECRET|KEY|PASSWORD|PASSWD|CREDENTIALS?)(?:_ID)?$/;

/**
 * Whether an environment variable's NAME marks its value secret. The one rule
 * the log masking and the typed environment share, so a variable is secret in
 * both or in neither.
 */
export function isSecretVariableName(name: string): boolean {
  return SECRET_VARIABLE_NAME.test(name.toUpperCase());
}

/**
 * The secret half of a Telegram bot token, after the bot's numeric id and the
 * colon. The id is not a secret — it is the bot's public user id — and it is
 * what tells two bots' failures apart in a journal.
 */
export const BOT_TOKEN_SECRET = /(?<=\d{5,}:)[A-Za-z0-9_-]{30,}/;

/** A JSON Web Token: a JSON header and payload (`eyJ…`, base64url of `{"`), then a signature. */
const JWT = /\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g;

/**
 * A provider key: `sk-…` (OpenAI `sk-proj-…`, Anthropic `sk-ant-api03-…`,
 * OpenRouter `sk-or-v1-…`, a provider's own `sk-…****1234` masked tail),
 * OpenRouter `or-v1-…`, Google `AIza…`, GitHub `ghp_` / `gho_` / `ghu_` /
 * `ghs_` / `ghr_` / `github_pat_` (the prefixes GitHub documents in "About
 * authentication to GitHub", read 2026-12-17). At least 8 characters after
 * `sk-`, so a `sk-SK` locale or a `sk-1` label survives.
 */
const PROVIDER_KEY =
  /\bsk-[A-Za-z0-9_*-]{8,}|\bor-v1-[A-Za-z0-9_*-]{6,}|\bAIza[0-9A-Za-z_-]{20,}|\bgh[pousr]_[A-Za-z0-9_]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}/g;

/** The credential after an HTTP `Bearer` scheme word (RFC 6750 `b64token`), or `Basic` in untrusted text. */
const BEARER = /\b(bearer\s+)([A-Za-z0-9._~+/-]+=*)/gi;
const BEARER_OR_BASIC = /\b((?:bearer|basic)\s+)([A-Za-z0-9._~+/-]+=*)/gi;

/**
 * A credential written as `name: value`, `name=value` or `"name": "value"` in
 * untrusted text — also JSON held as a string inside JSON (`\"name\":\"value\"`,
 * how OpenRouter carries the upstream body in `error.metadata.raw`); the name
 * and the JSON shape stay, the value goes.
 */
const NAMED_ASSIGNMENT =
  /\b([A-Za-z][A-Za-z0-9_-]*)(\\?["']?)\s*([:=])\s*(\\"(?:(?!\\").)*\\"|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|(?:(?:Bearer|Basic|Token)\s+)?[^\s"',;}\\]+)/gi;

/**
 * `name=value`, `name: value` or `"name": "value"` in text this process wrote —
 * a message, an error's message. The value stops at `&` and `#`, so a query
 * string keeps its other parameters, and spacing and quotes stay as written.
 */
const NAMED_VALUE =
  /\b([A-Za-z][A-Za-z0-9_-]*)(["']?)(\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s"',;}&#\\]+)/g;

/** A scheme word after a header name: the `BEARER` shape masks what follows it. */
const SCHEME_WORD = /^(?:bearer|basic|token)$/i;
const URL_START = /^[a-z][a-z0-9+.-]*:\/\//i;

/** The password of `scheme://user:password@host`; the user and host stay. */
const URL_PASSWORD = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s/?#@:"'<>]*:)([^\s/?#@"'<>]+)(?=@)/gi;

/**
 * A user with no password in an HTTP or WebSocket address. HTTP has no use for
 * a bare user but credentials — a Sentry DSN carries its key there — while a
 * database or SSH address names an account (`ssh://git@host`) and keeps it.
 */
const HTTP_USERINFO = /(\b(?:https?|wss?):\/\/)([^\s/?#@:"'<>]+)(?=@)/gi;

/** An HTTP address in untrusted text: its userinfo, host and the rest after the host. */
const HTTP_ADDRESS = /(https?:\/\/)([^/\s@]+@)?([^\s/?#]+)([^\s]*)/gi;

/** One query parameter: its separator, its name, its value. */
const QUERY_PARAMETER = /([?&;])([^=&#\s"'<>]+)=([^&#\s"'<>]*)/g;

/**
 * Query parameter names that carry a credential although the word is not a
 * secret in a field name — a `key` field is usually a lookup key, a `?key=` is
 * usually an API key.
 */
const QUERY_SECRET_NAMES = new Set(['key', 'sig', 'signature']);

/**
 * Whether a query parameter carries a credential: its name passes
 * `isSecretName` (the field-name test by default) or is `key` / `sig` / `signature`.
 */
export function isSecretQueryName(
  name: string,
  isSecretName: (name: string) => boolean = isSecretKeyName,
): boolean {
  return isSecretName(name) || QUERY_SECRET_NAMES.has(name.toLowerCase());
}

function decoded(name: string): string {
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

/**
 * Whether the word after `Bearer` is a credential rather than prose ("bearer
 * of the news", "Bearer token"): a digit, a lower-to-upper transition, a token
 * punctuation character, or 20 characters.
 */
function isBearerCredential(value: string): boolean {
  return /[\d._~+/=-]|[a-z][A-Z]/.test(value) || value.length >= 20;
}

/** How `maskSecretShapes` masks one string. */
export interface SecretShapeOptions {
  /** What replaces each secret. */
  readonly mask: string;
  /** Decides a query parameter (and, in untrusted text, an assignment) by its name. */
  readonly isSecretName: (name: string) => boolean;
  /**
   * Text written by someone else — a provider's error body — and stored or
   * shown as is. Stricter: every word after `Bearer` / `Basic` is a
   * credential, so is the value of a secret-named `name: value` / `"name":
   * "value"`, and an HTTP address loses its userinfo, query and fragment.
   */
  readonly untrusted?: boolean;
}

function maskAssignments(input: string, options: SecretShapeOptions): string {
  return input.replace(
    NAMED_ASSIGNMENT,
    (whole, name: string, nameQuote: string, separator: string, value: string) => {
      // A benign name may hold a JSON document as its string value: look inside it.
      if (!options.isSecretName(name)) {
        return value.length > 2 && value.startsWith('"')
          ? `${whole.slice(0, whole.length - value.length)}${maskAssignments(value, options)}`
          : whole;
      }
      const escaped = value.startsWith('\\"') ? '\\"' : undefined;
      const quote =
        escaped ?? (value.startsWith('"') || value.startsWith("'") ? value[0] : '');
      const masked = `${quote}${options.mask}${quote}`;
      return `${name}${nameQuote}${separator === ':' && nameQuote ? ': ' : '='}${masked}`;
    },
  );
}

/**
 * Mask the value of a secret-named `name=value` / `name: value` in text this
 * process wrote. After `=` or inside quotes the value is masked whatever it
 * is; after a bare colon only when it reads as a credential (`password:
 * hunter2`), so prose such as `verify token: jwt expired` keeps its reason.
 */
function maskNamedValues(input: string, options: SecretShapeOptions): string {
  return input.replace(
    NAMED_VALUE,
    (whole, name: string, nameQuote: string, separator: string, value: string) => {
      // An address keeps its host: the URL shapes below mask the secret parts of it.
      if (
        !options.isSecretName(name) ||
        value === options.mask ||
        SCHEME_WORD.test(value) ||
        URL_START.test(value)
      )
        return whole;
      const quote = value.startsWith('"') || value.startsWith("'") ? value[0] : '';
      if (quote === '' && separator.includes(':') && !isBearerCredential(value))
        return whole;
      return `${name}${nameQuote}${separator}${quote}${options.mask}${quote}`;
    },
  );
}

/** Mask the secrets that are a credential by their form alone: a bot token's secret half, a JWT, a provider key. */
export function maskKeyShapes(input: string, mask: string): string {
  return input
    .replace(new RegExp(BOT_TOKEN_SECRET.source, 'g'), mask)
    .replace(JWT, mask)
    .replace(PROVIDER_KEY, mask);
}

/** Mask every value after `Bearer` / `Basic`, prose or not — for text nobody here wrote. */
export function maskAuthorizationValues(input: string, mask: string): string {
  return input.replace(BEARER_OR_BASIC, `$1${mask}`);
}

/** Mask the password of `scheme://user:password@host`; the user and host stay. */
export function maskUrlPasswords(input: string, mask: string): string {
  return input.replace(URL_PASSWORD, `$1${mask}`);
}

/** Mask every shaped secret in `input`; the parts that say which bot, host or parameter stay. */
export function maskSecretShapes(input: string, options: SecretShapeOptions): string {
  const { mask, isSecretName, untrusted = false } = options;
  let output = maskKeyShapes(input, mask);
  if (untrusted) {
    output = maskAssignments(maskAuthorizationValues(output, mask), options).replace(
      HTTP_ADDRESS,
      (_whole, scheme: string, _userinfo, host: string, rest: string) =>
        `${scheme}${host}${rest.split(/[?#]/)[0] ?? ''}`,
    );
  } else {
    output = maskNamedValues(
      output.replace(BEARER, (whole, scheme: string, value: string) =>
        isBearerCredential(value) ? `${scheme}${mask}` : whole,
      ),
      options,
    ).replace(HTTP_USERINFO, `$1${mask}`);
  }
  return maskUrlPasswords(output, mask).replace(
    QUERY_PARAMETER,
    (whole, separator: string, name: string) => {
      return isSecretQueryName(decoded(name), isSecretName)
        ? `${separator}${name}=${mask}`
        : whole;
    },
  );
}
