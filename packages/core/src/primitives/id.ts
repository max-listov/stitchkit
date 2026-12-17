/**
 * Record ids: 24 characters, a lowercase letter and then 23 of `a-z0-9` — the shape of the
 * `@paralleldrive/cuid2` package's default `createId()`, so a column, a URL pattern or a
 * `z.cuid2()` check that holds such ids today accepts these, and old and new ids sort and store
 * alike. The characters are drawn from `crypto.getRandomValues`, which a page has on a plain
 * `http:` origin too, with rejection sampling so every character is equally likely: about 123
 * bits of randomness, more than a version 4 UUID's 122. The shape is the package's, the algorithm
 * is not — an id carries no time, counter or host and is not ordered.
 *
 * An id is a name, not a secret: it travels in URLs, logs and pages. A credential is a token made
 * for that — `defineOpaqueToken` in `stitchkit/server`.
 */
import { isRecord } from '../internal/typed';

const LETTERS = 'abcdefghijklmnopqrstuvwxyz';
const CHARACTERS = '0123456789abcdefghijklmnopqrstuvwxyz';
const ID_LENGTH = 24;
/** Bytes per draw: an id needs 24, and a byte is drawn again with a chance of 22/256 for the letter and 4/256 after it. */
const BYTES_PER_DRAW = 32;

function randomBytes(): Uint8Array {
  const runtime: unknown = Reflect.get(globalThis, 'crypto');
  if (!isRecord(runtime) || typeof runtime.getRandomValues !== 'function') {
    throw new TypeError(
      '[stitchkit] createId requires crypto.getRandomValues (on React Native, install a Web Crypto getRandomValues polyfill)',
    );
  }
  return crypto.getRandomValues(new Uint8Array(BYTES_PER_DRAW));
}

/**
 * A new random record id of cuid2's shape, `[a-z][a-z0-9]{23}`; browser-safe. Not a secret: a
 * credential is an opaque token (`defineOpaqueToken`).
 */
export function createId(): string {
  let id = '';
  while (id.length < ID_LENGTH) {
    for (const byte of randomBytes()) {
      if (id.length === ID_LENGTH) break;
      const alphabet = id.length === 0 ? LETTERS : CHARACTERS;
      // The largest multiple of the alphabet's length below 256: a byte above it would favour the
      // first characters, so it is drawn again instead of folded in.
      const accepted = 256 - (256 % alphabet.length);
      if (byte < accepted) id += alphabet.charAt(byte % alphabet.length);
    }
  }
  return id;
}
