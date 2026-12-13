import { serializeCanonicalJson } from './canonical-json';

/**
 * A stable identity for a call's arguments — one digest, two callers.
 *
 * Two callers need the same thing for different reasons. The MCP round keys a
 * tool invocation by `(operation, arguments)` so a retry is recognised as the
 * same round; a watched read keys its shared source by `(operation, arguments)`
 * so two browsers asking the same question are one read on the server. If those
 * two computed the key differently, the same arguments would be the same round
 * and two different watches — and nothing would say so.
 *
 * The stability that matters is key order: `{a:1,b:2}` and `{b:2,a:1}` are the
 * same arguments and `JSON.stringify` disagrees, so a naive key silently splits
 * one shared source into two whenever a caller builds its object in a different
 * order. That is not a hypothetical: object literal order follows the source
 * that wrote it, and two components asking the same question rarely share one.
 *
 * ## Why this is not SHA-256
 *
 * It was, and that made every watched read fail on an ordinary intranet. Web
 * Crypto — `crypto.subtle` — exists only in a **secure context**, so a page
 * served over plain HTTP from a LAN name has no `crypto.subtle` at all and the
 * first digest throws `Cannot read properties of undefined`. `localhost` is
 * secure by definition, which is exactly why nothing caught it until a browser
 * opened the app by its name.
 *
 * The fix is not a fallback, it is admitting what this is for: **identity, not
 * secrecy**. Nothing here resists an adversary — an attacker who can choose your
 * watch arguments can already ask the question directly. So the requirement is
 * distribution and determinism, both ends agreeing, and no ambient capability;
 * a cryptographic hash bought none of that and cost the entire non-secure web.
 *
 * Being synchronous is the second thing it buys. A promise for a key made the
 * first subscription of a question asynchronous, which meant a component could
 * not be handed a retained value in the same turn it subscribed.
 */

/**
 * 128 bits over a string, as four mixed 32-bit lanes.
 *
 * Four lanes rather than one because a collision here is not a slow path, it is
 * **two different questions sharing one answer** — at 32 bits a few thousand
 * live keys would collide about as often as a coin lands twice, and at 128 the
 * question stops being worth asking. Each lane starts from its own constant and
 * mixes with its own multiplier, so they do not move together.
 */
function finishLanes(a: number, b: number, c: number, d: number): string {
  // A final avalanche per lane, then one cross-mix, so a change in the last
  // unit reaches every lane rather than only the one it landed in.
  const a1 = a ^ (b >>> 15);
  const b1 = b ^ (c >>> 13);
  const c1 = c ^ (d >>> 11);
  const d1 = d ^ (a1 >>> 9);
  const lanes = [
    Math.imul(a1 ^ (a1 >>> 16), 0x2246f4b3) >>> 0,
    Math.imul(b1 ^ (b1 >>> 13), 0x9e3779b1) >>> 0,
    Math.imul(c1 ^ (c1 >>> 16), 0x85ebca6b) >>> 0,
    Math.imul(d1 ^ (d1 >>> 15), 0xc2b2ae35) >>> 0,
  ];
  return lanes.map((lane) => lane.toString(16).padStart(8, '0')).join('');
}

function mix128(input: string): string {
  let a = 0x9e3779b9;
  let b = 0x85ebca6b;
  let c = 0xc2b2ae35;
  let d = 0x27d4eb2f;
  for (let index = 0; index < input.length; index += 1) {
    const code = input.charCodeAt(index);
    a = Math.imul(a ^ code, 0x85ebca77);
    b = Math.imul(b ^ code, 0xc2b2ae3d);
    c = Math.imul(c ^ code, 0x27d4eb2f);
    d = Math.imul(d ^ code, 0x165667b1);
    a = (a << 13) | (a >>> 19);
    b = (b << 17) | (b >>> 15);
    c = (c << 7) | (c >>> 25);
    d = (d << 11) | (d >>> 21);
  }
  return finishLanes(a, b, c, d);
}

/** 128-bit deterministic identity over raw bytes — synchronous and portable across runtimes. */
export function digestBytes(bytes: Uint8Array): string {
  let a = 0x9e3779b9 ^ bytes.byteLength;
  let b = 0x85ebca6b;
  let c = 0xc2b2ae35;
  let d = 0x27d4eb2f;
  for (let index = 0; index < bytes.byteLength; index += 1) {
    const byte = bytes[index] ?? 0;
    a = Math.imul(a ^ byte, 0x85ebca77);
    b = Math.imul(b ^ byte, 0xc2b2ae3d);
    c = Math.imul(c ^ byte, 0x27d4eb2f);
    d = Math.imul(d ^ byte, 0x165667b1);
    a = (a << 13) | (a >>> 19);
    b = (b << 17) | (b >>> 15);
    c = (c << 7) | (c >>> 25);
    d = (d << 11) | (d >>> 21);
  }
  return finishLanes(a, b, c, d);
}

/**
 * A bounded, order-independent identity for a call's arguments.
 *
 * 128 bits as 32 lowercase hex characters. Deterministic across runtimes and
 * across both ends of a socket, synchronous, and dependent on no ambient
 * capability — see the module header for why that last one is the whole point.
 *
 * What it cannot do, stated because the limit is easy to walk into: values
 * `JSON.stringify` drops or transforms — `undefined` members, a `Date`, a `Map`,
 * a `BigInt` (which throws) — are not distinguished, or not survivable, here.
 * Contract arguments are parsed JSON, so this is the argument shape by
 * construction; a caller digesting something else has to say what it means.
 */
export function argumentsDigest(args: Record<string, unknown>): string {
  return canonicalDigest(args);
}

/**
 * The 128-bit identity over an already-canonicalised JSON string.
 *
 * Callers that already hold the canonical text — such as the watch hub
 * comparing a new reading against its previous signature — hash that text
 * directly instead of traversing the value a second time.
 */
export function digestCanonicalText(canonical: string): string {
  return mix128(canonical);
}

/**
 * The same 128-bit identity over any JSON value — a schema, a set of
 * operations — for callers whose subject is not a call's arguments.
 */
export function canonicalDigest(value: unknown): string {
  return digestCanonicalText(serializeCanonicalJson(value));
}
