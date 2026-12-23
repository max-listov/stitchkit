/**
 * Runtime-adaptive password hashing with Argon2id on Bun, self-describing
 * asynchronous scrypt on Node, password length DoS bounds, constant-work
 * dummy verification against user enumeration, and lazy rehash/legacy upgrades.
 *
 * Uses zero `@types/bun` declarations so `stitchkit/node` retains full parity
 * without Bun types in published `.d.ts` files (PRINCIPLES I6, I10, I12).
 */
import { randomBytes, scrypt as scryptCallback } from 'node:crypto';
import {
  assertPositiveSafeInteger,
  isPositiveSafeInteger,
} from '../../internal/positive-integer';
import {
  decodeBase64UrlStrict,
  encodeBase64UrlFast,
  timingSafeBytesEqual,
} from './crypto-shared';

const DEFAULT_MAX_PASSWORD_BYTES = 128;
const MIN_MAX_PASSWORD_BYTES = 16;
const MAX_MAX_PASSWORD_BYTES = 4096;

const DEFAULT_ARGON2_MEMORY_COST = 19_456;
const DEFAULT_ARGON2_TIME_COST = 2;
const MIN_ARGON2_MEMORY_COST = 4_096;
const MAX_ARGON2_MEMORY_COST = 262_144;
const MAX_ARGON2_TIME_COST = 16;
const MAX_ARGON2_PARALLELISM = 8;

const DEFAULT_SCRYPT_N = 16_384;
const DEFAULT_SCRYPT_R = 8;
const DEFAULT_SCRYPT_P = 1;
const DEFAULT_SCRYPT_KEY_LEN = 32;
const DEFAULT_SCRYPT_SALT_BYTES = 16;
const MIN_SCRYPT_N = 1_024;
const MAX_SCRYPT_N = 262_144;
const MAX_SCRYPT_R = 16;
const MAX_SCRYPT_P = 8;
const MAX_SCRYPT_WORK = 262_144 * 8;
const MAX_SCRYPT_MEMORY_BYTES = 256 * 1024 * 1024;

const encoder = new TextEncoder();

/** Algorithm selection mode for {@link createPasswordHasher}. */
export type PasswordHashAlgorithm = 'auto' | 'argon2id' | 'scrypt';

/** Argon2id tuning options (used on Bun when Argon2id is active). */
export interface PasswordArgon2Options {
  /** Memory cost in KiB (default 19456 = 19 MiB; OWASP baseline). */
  readonly memoryCost?: number;
  /** Iteration count (default 2; OWASP baseline). */
  readonly timeCost?: number;
}

/** Asynchronous scrypt tuning options (used on Node or when `algorithm: 'scrypt'`). */
export interface PasswordScryptOptions {
  /** CPU/memory cost power of two (default 16384). */
  readonly N?: number;
  /** Block size parameter (default 8). */
  readonly r?: number;
  /** Parallelization parameter (default 1). */
  readonly p?: number;
  /** Derived key length in bytes (default 32, allowed 32..64). */
  readonly keyLen?: number;
  /** Random salt length in bytes (default 16, allowed 16..64). */
  readonly saltBytes?: number;
}

/** Legacy password hash verifier invoked during lazy migration to current hashes. */
export interface PasswordLegacyVerifier {
  /** Human-readable verifier name for diagnostics. */
  readonly name: string;
  /** Return `true` when `storedHash` belongs to this legacy format. */
  matches(storedHash: string): boolean;
  /** Verify `plain` against `storedHash` in constant time. */
  verify(plain: string, storedHash: string): boolean | Promise<boolean>;
}

/** Configuration for {@link createPasswordHasher}. */
export interface PasswordHasherConfig {
  /** Active hashing algorithm: `'auto'` (Argon2id on Bun, scrypt on Node), `'argon2id'`, or `'scrypt'`. */
  readonly algorithm?: PasswordHashAlgorithm;
  /** Maximum accepted password length in UTF-8 bytes (integer 16..4096, default 128). */
  readonly maxLength?: number;
  /** Argon2id parameters when hashing with Argon2id. */
  readonly argon2?: PasswordArgon2Options;
  /** Scrypt parameters when hashing with scrypt. */
  readonly scrypt?: PasswordScryptOptions;
  /** Optional ordered legacy verifiers for zero-reset password migration. */
  readonly legacyVerifiers?: readonly PasswordLegacyVerifier[];
}

/**
 * Password hashing and verification helper returned by {@link createPasswordHasher}.
 *
 * Passwords are encoded as raw UTF-8 without implicit Unicode normalization;
 * applications that require NFKC normalization (for example when migrating from
 * an auth provider that normalizes passwords) should normalize `plain` before
 * calling `hash()`, `verify()`, or `verifyOrDummy()`.
 */
export interface PasswordHasher {
  /** Resolved active algorithm (`'argon2id'` or `'scrypt'`). */
  readonly algorithm: 'argon2id' | 'scrypt';
  /** Hash a password with the active algorithm and parameters (UTF-8 as-is, no NFKC). */
  hash(plain: string): Promise<string>;
  /** Verify a password against a stored hash (current format or legacy verifier). */
  verify(plain: string, storedHash: string): Promise<boolean>;
  /**
   * Verify a password against `storedHash`, or run a real cached dummy verification
   * and return `false` whenever `storedHash` is absent, malformed, or unrecognized —
   * mitigating timing user enumeration across missing and corrupted records.
   */
  verifyOrDummy(plain: string, storedHash: string | null | undefined): Promise<boolean>;
  /**
   * Return `true` when `storedHash` uses a legacy format, a different algorithm,
   * or weaker cost parameters than configured (never downgrades stronger hashes
   * of the active algorithm).
   */
  needsRehash(storedHash: string): boolean;
}

interface BunPasswordRuntime {
  hash(
    password: string,
    options: { algorithm: 'argon2id'; memoryCost: number; timeCost: number },
  ): Promise<string>;
  verify(password: string, hash: string): Promise<boolean>;
}

function getBunPasswordRuntime(): BunPasswordRuntime | undefined {
  const bun: unknown = Reflect.get(globalThis, 'Bun');
  if (typeof bun !== 'object' || bun === null) return undefined;
  const password: unknown = Reflect.get(bun, 'password');
  if (typeof password !== 'object' || password === null) return undefined;
  const hashFn: unknown = Reflect.get(password, 'hash');
  const verifyFn: unknown = Reflect.get(password, 'verify');
  if (typeof hashFn !== 'function' || typeof verifyFn !== 'function') return undefined;
  return {
    hash: (plain, options) => Reflect.apply(hashFn, password, [plain, options]),
    verify: (plain, hash) => Reflect.apply(verifyFn, password, [plain, hash]),
  };
}

function isPowerOfTwo(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 2 && (value & (value - 1)) === 0;
}

function scryptMemoryRequired(N: number, r: number, p: number): number {
  return 128 * r * (N + p + 2);
}

function assertScryptBounds(
  N: number,
  r: number,
  p: number,
  keyLen: number,
  saltBytes: number,
): void {
  if (!isPowerOfTwo(N) || N < MIN_SCRYPT_N || N > MAX_SCRYPT_N) {
    throw new RangeError(
      `[stitchkit] scrypt N must be a power of two between ${MIN_SCRYPT_N} and ${MAX_SCRYPT_N} (got ${String(N)})`,
    );
  }
  if (!isPositiveSafeInteger(r) || r > MAX_SCRYPT_R) {
    throw new RangeError(
      `[stitchkit] scrypt r must be an integer 1..${MAX_SCRYPT_R} (got ${String(r)})`,
    );
  }
  if (!isPositiveSafeInteger(p) || p > MAX_SCRYPT_P) {
    throw new RangeError(
      `[stitchkit] scrypt p must be an integer 1..${MAX_SCRYPT_P} (got ${String(p)})`,
    );
  }
  if (
    N * r * p > MAX_SCRYPT_WORK ||
    scryptMemoryRequired(N, r, p) > MAX_SCRYPT_MEMORY_BYTES
  ) {
    throw new RangeError(
      '[stitchkit] scrypt parameters exceed bounded CPU/memory safety limits',
    );
  }
  if (!Number.isSafeInteger(keyLen) || keyLen < 32 || keyLen > 64) {
    throw new RangeError(
      `[stitchkit] scrypt keyLen must be an integer 32..64 (got ${String(keyLen)})`,
    );
  }
  if (!Number.isSafeInteger(saltBytes) || saltBytes < 16 || saltBytes > 64) {
    throw new RangeError(
      `[stitchkit] scrypt saltBytes must be an integer 16..64 (got ${String(saltBytes)})`,
    );
  }
}

function scryptAsync(
  plain: string,
  salt: Uint8Array,
  keyLen: number,
  N: number,
  r: number,
  p: number,
): Promise<Uint8Array> {
  const maxmem = scryptMemoryRequired(N, r, p) + 1024;
  return new Promise((resolve, reject) => {
    scryptCallback(plain, salt, keyLen, { N, r, p, maxmem }, (error, derivedKey) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(
        new Uint8Array(derivedKey.buffer, derivedKey.byteOffset, derivedKey.byteLength),
      );
    });
  });
}

interface ParsedScryptHash {
  readonly N: number;
  readonly r: number;
  readonly p: number;
  readonly salt: Uint8Array;
  readonly derivedKey: Uint8Array;
}

function parseScryptHash(stored: string): ParsedScryptHash | null {
  const parts = stored.split('$');
  if (parts.length !== 5 || parts[0] !== '' || parts[1] !== 'scrypt') return null;
  const paramMatch = /^N=(\d+),r=(\d+),p=(\d+)$/.exec(parts[2] ?? '');
  if (!paramMatch) return null;
  const N = Number(paramMatch[1]);
  const r = Number(paramMatch[2]);
  const p = Number(paramMatch[3]);
  try {
    const salt = decodeBase64UrlStrict(parts[3] ?? '');
    const derivedKey = decodeBase64UrlStrict(parts[4] ?? '');
    assertScryptBounds(N, r, p, derivedKey.byteLength, salt.byteLength);
    return { N, r, p, salt, derivedKey };
  } catch {
    return null;
  }
}

interface ParsedArgon2Params {
  readonly memoryCost: number;
  readonly timeCost: number;
  readonly parallelism: number;
}

function parseArgon2idParams(stored: string): ParsedArgon2Params | null {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== '' || parts[1] !== 'argon2id') return null;
  if (parts[2] !== 'v=19') return null;
  const paramMatch = /^m=(\d+),t=(\d+),p=(\d+)$/.exec(parts[3] ?? '');
  if (!paramMatch) return null;
  const memoryCost = Number(paramMatch[1]);
  const timeCost = Number(paramMatch[2]);
  const parallelism = Number(paramMatch[3]);
  if (
    !Number.isSafeInteger(memoryCost) ||
    memoryCost < MIN_ARGON2_MEMORY_COST ||
    memoryCost > MAX_ARGON2_MEMORY_COST ||
    !isPositiveSafeInteger(timeCost) ||
    timeCost > MAX_ARGON2_TIME_COST ||
    !isPositiveSafeInteger(parallelism) ||
    parallelism > MAX_ARGON2_PARALLELISM
  ) {
    return null;
  }
  return { memoryCost, timeCost, parallelism };
}

/**
 * Create a domain-free password hasher that prefers Argon2id on Bun and
 * self-describing asynchronous scrypt on Node, enforces a bounded password
 * length against DoS, and supplies a cached dummy verification path.
 */
export function createPasswordHasher(config: PasswordHasherConfig = {}): PasswordHasher {
  const maxLength = config.maxLength ?? DEFAULT_MAX_PASSWORD_BYTES;
  assertPositiveSafeInteger('PasswordHasherConfig.maxLength', maxLength);
  if (maxLength < MIN_MAX_PASSWORD_BYTES || maxLength > MAX_MAX_PASSWORD_BYTES) {
    throw new RangeError(
      `[stitchkit] PasswordHasherConfig.maxLength must be between ${MIN_MAX_PASSWORD_BYTES} and ${MAX_MAX_PASSWORD_BYTES} (got ${maxLength})`,
    );
  }

  const memoryCost = config.argon2?.memoryCost ?? DEFAULT_ARGON2_MEMORY_COST;
  const timeCost = config.argon2?.timeCost ?? DEFAULT_ARGON2_TIME_COST;
  if (
    !Number.isSafeInteger(memoryCost) ||
    memoryCost < MIN_ARGON2_MEMORY_COST ||
    memoryCost > MAX_ARGON2_MEMORY_COST
  ) {
    throw new RangeError(
      `[stitchkit] PasswordHasherConfig.argon2.memoryCost must be between ${MIN_ARGON2_MEMORY_COST} and ${MAX_ARGON2_MEMORY_COST}`,
    );
  }
  if (!isPositiveSafeInteger(timeCost) || timeCost > MAX_ARGON2_TIME_COST) {
    throw new RangeError(
      `[stitchkit] PasswordHasherConfig.argon2.timeCost must be between 1 and ${MAX_ARGON2_TIME_COST}`,
    );
  }

  const scryptN = config.scrypt?.N ?? DEFAULT_SCRYPT_N;
  const scryptR = config.scrypt?.r ?? DEFAULT_SCRYPT_R;
  const scryptP = config.scrypt?.p ?? DEFAULT_SCRYPT_P;
  const scryptKeyLen = config.scrypt?.keyLen ?? DEFAULT_SCRYPT_KEY_LEN;
  const scryptSaltBytes = config.scrypt?.saltBytes ?? DEFAULT_SCRYPT_SALT_BYTES;
  assertScryptBounds(scryptN, scryptR, scryptP, scryptKeyLen, scryptSaltBytes);

  const requestedAlgorithm = config.algorithm ?? 'auto';
  if (
    requestedAlgorithm !== 'auto' &&
    requestedAlgorithm !== 'argon2id' &&
    requestedAlgorithm !== 'scrypt'
  ) {
    throw new TypeError(
      `[stitchkit] PasswordHasherConfig.algorithm must be "auto", "argon2id", or "scrypt"`,
    );
  }

  const bunPassword = getBunPasswordRuntime();
  if (requestedAlgorithm === 'argon2id' && !bunPassword) {
    throw new Error(
      '[stitchkit] PasswordHasherConfig.algorithm="argon2id" requires Bun.password; use "auto" or "scrypt" on Node',
    );
  }
  const activeAlgorithm: 'argon2id' | 'scrypt' =
    requestedAlgorithm === 'auto'
      ? bunPassword
        ? 'argon2id'
        : 'scrypt'
      : requestedAlgorithm;

  const legacyVerifiers = config.legacyVerifiers ? [...config.legacyVerifiers] : [];
  let cachedDummyPromise: Promise<string> | undefined;

  function isWithinLengthBounds(plain: string): boolean {
    if (typeof plain !== 'string' || plain.length === 0) return false;
    return encoder.encode(plain).byteLength <= maxLength;
  }

  async function hashInternal(plain: string): Promise<string> {
    if (activeAlgorithm === 'argon2id' && bunPassword) {
      return bunPassword.hash(plain, { algorithm: 'argon2id', memoryCost, timeCost });
    }
    const salt = randomBytes(scryptSaltBytes);
    const derived = await scryptAsync(
      plain,
      salt,
      scryptKeyLen,
      scryptN,
      scryptR,
      scryptP,
    );
    return `$scrypt$N=${scryptN},r=${scryptR},p=${scryptP}$${encodeBase64UrlFast(salt)}$${encodeBase64UrlFast(derived)}`;
  }

  function getDummyHash(): Promise<string> {
    if (!cachedDummyPromise) {
      const dummySecret = encodeBase64UrlFast(randomBytes(24));
      cachedDummyPromise = hashInternal(dummySecret);
    }
    return cachedDummyPromise;
  }

  async function hash(plain: string): Promise<string> {
    if (typeof plain !== 'string' || plain.length === 0) {
      throw new TypeError('[stitchkit] password must be a non-empty string');
    }
    const byteLength = encoder.encode(plain).byteLength;
    if (byteLength > maxLength) {
      throw new RangeError(
        `[stitchkit] password exceeds maxLength of ${maxLength} UTF-8 bytes (got ${byteLength})`,
      );
    }
    return hashInternal(plain);
  }

  async function verifyInternal(
    plain: string,
    storedHash: string,
  ): Promise<{ readonly matched: boolean; readonly ranKdf: boolean }> {
    if (!isWithinLengthBounds(plain)) return { matched: false, ranKdf: false };
    if (typeof storedHash !== 'string' || storedHash.length === 0) {
      return { matched: false, ranKdf: false };
    }

    if (storedHash.startsWith('$scrypt$')) {
      const parsed = parseScryptHash(storedHash);
      if (!parsed) return { matched: false, ranKdf: false };
      const derived = await scryptAsync(
        plain,
        parsed.salt,
        parsed.derivedKey.byteLength,
        parsed.N,
        parsed.r,
        parsed.p,
      );
      return { matched: timingSafeBytesEqual(derived, parsed.derivedKey), ranKdf: true };
    }

    if (storedHash.startsWith('$argon2id$')) {
      if (!bunPassword) return { matched: false, ranKdf: false };
      const parsed = parseArgon2idParams(storedHash);
      if (!parsed) return { matched: false, ranKdf: false };
      return { matched: await bunPassword.verify(plain, storedHash), ranKdf: true };
    }

    for (const legacy of legacyVerifiers) {
      if (legacy.matches(storedHash)) {
        return { matched: Boolean(await legacy.verify(plain, storedHash)), ranKdf: true };
      }
    }
    return { matched: false, ranKdf: false };
  }

  async function verify(plain: string, storedHash: string): Promise<boolean> {
    const result = await verifyInternal(plain, storedHash);
    return result.matched;
  }

  async function verifyOrDummy(
    plain: string,
    storedHash: string | null | undefined,
  ): Promise<boolean> {
    if (!isWithinLengthBounds(plain)) return false;
    if (typeof storedHash === 'string' && storedHash.length > 0) {
      const result = await verifyInternal(plain, storedHash);
      if (result.ranKdf) {
        return result.matched;
      }
    }
    // Run real KDF work on missing, malformed, or unrecognized hashes to avoid timing leaks.
    const dummy = await getDummyHash();
    await verifyInternal(plain, dummy);
    return false;
  }

  function needsRehash(storedHash: string): boolean {
    if (typeof storedHash !== 'string' || storedHash.length === 0) return true;
    if (activeAlgorithm === 'argon2id') {
      const parsed = parseArgon2idParams(storedHash);
      if (!parsed) return true;
      return parsed.memoryCost < memoryCost || parsed.timeCost < timeCost;
    }
    const parsed = parseScryptHash(storedHash);
    if (!parsed) return true;
    return (
      parsed.N < scryptN ||
      parsed.r < scryptR ||
      parsed.p < scryptP ||
      parsed.derivedKey.byteLength < scryptKeyLen
    );
  }

  return {
    algorithm: activeAlgorithm,
    hash,
    verify,
    verifyOrDummy,
    needsRehash,
  };
}
