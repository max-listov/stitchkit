/** Typed reason why {@link createSafeFetch} refused or stopped an outbound request. */
export type SafeFetchErrorReason =
  | 'invalid-url'
  | 'disallowed-scheme'
  | 'https-required'
  | 'credentials-not-allowed'
  | 'private-address'
  | 'redirect-pivot'
  | 'dns-empty'
  | 'dns-invalid'
  | 'redirect-limit'
  | 'redirect-invalid'
  | 'response-too-large'
  | 'timeout'
  | 'body-timeout'
  | 'idle-timeout'
  | 'unsupported-encoding';

/** Cross-chunk brand for `SafeFetchError`, surviving bundler chunk splits across entrypoints. */
const SAFE_FETCH_ERROR_BRAND = Symbol.for('stitchkit.SafeFetchError');

/** Typed error thrown when {@link createSafeFetch} refuses a URL, address, redirect, limit, or deadline. */
export class SafeFetchError extends Error {
  readonly name = 'SafeFetchError';
  readonly reason: SafeFetchErrorReason;

  constructor(reason: SafeFetchErrorReason, message: string, options?: ErrorOptions) {
    super(message, options);
    this.reason = reason;
    // Non-enumerable own brand — invisible to JSON / spread, survives bundler chunk splits.
    Object.defineProperty(this, SAFE_FETCH_ERROR_BRAND, { value: true });
  }

  /** Cross-chunk predicate that rejects prototype-delegated fakes (`Object.create`). */
  static is(error: unknown): error is SafeFetchError {
    return (
      typeof error === 'object' &&
      error !== null &&
      Object.hasOwn(error, SAFE_FETCH_ERROR_BRAND)
    );
  }

  /** Brand-backed `instanceof` so separate bundle chunks recognize each other's instances. */
  static [Symbol.hasInstance](value: unknown): boolean {
    return SafeFetchError.is(value);
  }
}

/** Whether `error` is an address-privacy refusal that `allowPrivateHosts` could lift. */
export function isSafeFetchPrivacyRefusal(error: unknown): error is SafeFetchError {
  return (
    SafeFetchError.is(error) &&
    (error.reason === 'private-address' || error.reason === 'redirect-pivot')
  );
}

/** Whether `error` is a boundary/security refusal that callers like update fallbacks must never swallow. */
export function isSafeFetchSecurityRefusal(error: unknown): error is SafeFetchError {
  return (
    SafeFetchError.is(error) &&
    (error.reason === 'private-address' ||
      error.reason === 'redirect-pivot' ||
      error.reason === 'disallowed-scheme' ||
      error.reason === 'https-required' ||
      error.reason === 'credentials-not-allowed')
  );
}
