/**
 * Pure, storage-agnostic refresh-token rotation state machine with
 * deterministic idempotent next-token derivation, replay-window handling,
 * reuse/theft classification, and zero-downtime secret rotation.
 *
 * Binds the presented parent token `T_g` (never stored in the database) into
 * `T_{g+1}` so a read-only database dump plus server secret cannot forge active
 * refresh tokens, while keeping database lookup hashes stable across secret
 * rotations via domain-separated SHA-256 over 256-bit tokens (PRINCIPLES I4, I12).
 */
import { randomBytes } from 'node:crypto';
import { assertTimerMs } from '../../internal/deadline';
import { isPositiveSafeInteger } from '../../internal/positive-integer';
import { secretsEqual } from '../../internal/secret-equal';
import {
  assertSafeLabel,
  deriveHkdfKey,
  encodeBase64UrlFast,
  hmacSha256Bytes,
  normalizeSecretBytes,
  type SecretInput,
  shaDigestHex,
} from './crypto-shared';

const PRIMITIVE_TAG = 'stitchkit:refresh-rotation:v1';
const DEFAULT_REPLAY_WINDOW_MS = 10_000;
const MIN_TOKEN_BYTES = 32;
const MAX_TOKEN_BYTES = 64;

/** Configuration for {@link createRefreshRotation}. */
export interface RefreshRotationConfig {
  /** Active master secret (at least 32 bytes) used to derive deterministic next tokens. */
  readonly secret: SecretInput;
  /** Optional retired secrets tried during replay-window recovery after a secret rotation. */
  readonly previousSecrets?: readonly SecretInput[];
  /** Domain-separation purpose (default `'refresh-rotation'`). */
  readonly purpose?: string;
  /** Milliseconds after a rotation during which re-presenting the previous token yields idempotent replay (default 10000; 0 disables grace window). */
  readonly replayWindowMs?: number;
  /** Entropy size in bytes for issued initial refresh tokens (integer 32..64, default 32). */
  readonly tokenBytes?: number;
  /** Optional millisecond clock for deterministic tests (default `Date.now`). */
  readonly now?: () => number;
}

/** Minimal family state persisted by the application and passed to {@link RefreshRotation.classify}. */
export interface RefreshFamilyState {
  /** Unique family identifier (non-empty, no NUL). */
  readonly familyId: string;
  /** Current positive integer generation (`>= 1`). */
  readonly generation: number;
  /** Stored SHA-256 digest of the current generation's token. */
  readonly currentTokenHash: string;
  /** Stored SHA-256 digest of the immediately preceding generation's token, if rotated at least once. */
  readonly previousTokenHash?: string | null;
  /** Epoch milliseconds when the most recent rotation occurred (never extended on replay). */
  readonly rotatedAtMs?: number | null;
  /** True when the family has already been revoked. */
  readonly revoked?: boolean;
  /** Optional family expiration timestamp in epoch milliseconds. */
  readonly expiresAtMs?: number | null;
}

/** Input passed to {@link RefreshRotation.classify}. */
export interface RefreshRotationClassifyInput {
  /** Raw refresh token presented by the client. */
  readonly presentedToken: string;
  /** Current persisted state of the token family. */
  readonly state: RefreshFamilyState;
  /** Optional override for current epoch milliseconds (defaults to `config.now()`). */
  readonly nowMs?: number;
}

/** Initial token tuple returned by {@link RefreshRotation.issueFamily}. */
export interface IssuedRefreshToken {
  readonly token: string;
  readonly tokenHash: string;
  readonly generation: 1;
}

/** Derived next token tuple returned by {@link RefreshRotation.deriveNextToken}. */
export interface DerivedRefreshToken {
  readonly token: string;
  readonly tokenHash: string;
}

/** Discriminated classification returned by {@link RefreshRotation.classify}. */
export type RefreshRotationVerdict =
  | {
      readonly status: 'rotated';
      readonly nextToken: string;
      readonly nextTokenHash: string;
      readonly nextGeneration: number;
      readonly rotatedAtMs: number;
    }
  | {
      readonly status: 'replayed_in_window';
      readonly currentToken: string;
      readonly currentTokenHash: string;
      readonly generation: number;
      /** `true` when `currentToken` was reconstructed using a retired secret in `previousSecrets`. */
      readonly keyRotated: boolean;
    }
  | {
      readonly status: 'reused_theft';
      readonly familyId: string;
      readonly generation: number;
    }
  | {
      readonly status: 'invalid';
      readonly reason: 'revoked' | 'expired' | 'token_mismatch' | 'key_mismatch';
    };

/** Pure refresh-token rotation engine returned by {@link createRefreshRotation}. */
export interface RefreshRotation {
  /** Mint a new 256-bit generation-1 refresh token and its storage hash. */
  issueFamily(): IssuedRefreshToken;
  /** Compute the stable domain-separated SHA-256 storage hash for a raw refresh token. */
  hash(token: string): string;
  /** Deterministically derive the next token for `(familyId, generation, presentedToken)`. */
  deriveNextToken(input: {
    readonly familyId: string;
    readonly generation: number;
    readonly presentedToken: string;
  }): DerivedRefreshToken;
  /** Classify a presented refresh token against persisted family state without performing any I/O. */
  classify(input: RefreshRotationClassifyInput): RefreshRotationVerdict;
}

/**
 * Create a pure, database-free refresh-token rotation state machine supporting
 * idempotent retries within `replayWindowMs`, theft detection outside the window,
 * and zero-downtime secret rotation via `previousSecrets`.
 */
export function createRefreshRotation(config: RefreshRotationConfig): RefreshRotation {
  const purpose = assertSafeLabel(
    config.purpose ?? 'refresh-rotation',
    'RefreshRotationConfig.purpose',
  );
  const replayWindowMs = config.replayWindowMs ?? DEFAULT_REPLAY_WINDOW_MS;
  if (replayWindowMs !== 0) {
    assertTimerMs('RefreshRotationConfig.replayWindowMs', replayWindowMs);
  }
  const tokenBytes = config.tokenBytes ?? MIN_TOKEN_BYTES;
  if (
    !Number.isSafeInteger(tokenBytes) ||
    tokenBytes < MIN_TOKEN_BYTES ||
    tokenBytes > MAX_TOKEN_BYTES
  ) {
    throw new RangeError(
      `[stitchkit] RefreshRotationConfig.tokenBytes must be an integer between ${MIN_TOKEN_BYTES} and ${MAX_TOKEN_BYTES}`,
    );
  }

  const activeKey = deriveHkdfKey(
    normalizeSecretBytes(config.secret, 'RefreshRotationConfig.secret'),
    PRIMITIVE_TAG,
    purpose,
    32,
  );
  const previousKeys = (config.previousSecrets ?? []).map((secret, index) =>
    deriveHkdfKey(
      normalizeSecretBytes(secret, `RefreshRotationConfig.previousSecrets[${index}]`),
      PRIMITIVE_TAG,
      purpose,
      32,
    ),
  );
  const now = config.now ?? (() => Date.now());

  function hash(token: string): string {
    if (typeof token !== 'string' || token.length === 0) {
      throw new TypeError('[stitchkit] refresh token must be a non-empty string');
    }
    return shaDigestHex('sha256', `${PRIMITIVE_TAG}\0${purpose}\0${token}`);
  }

  function deriveWithKey(
    key: Uint8Array,
    familyId: string,
    generation: number,
    presentedToken: string,
  ): DerivedRefreshToken {
    const safeFamily = assertSafeLabel(familyId, 'RefreshFamilyState.familyId', 256);
    if (!Number.isSafeInteger(generation) || generation < 2) {
      throw new RangeError(
        `[stitchkit] refresh token next generation must be an integer >= 2 (got ${String(generation)})`,
      );
    }
    const derivedBytes = hmacSha256Bytes(
      key,
      `${PRIMITIVE_TAG}\0${safeFamily}\0${generation}\0${presentedToken}`,
    );
    const token = encodeBase64UrlFast(derivedBytes);
    return { token, tokenHash: hash(token) };
  }

  function issueFamily(): IssuedRefreshToken {
    const token = encodeBase64UrlFast(randomBytes(tokenBytes));
    return {
      token,
      tokenHash: hash(token),
      generation: 1,
    };
  }

  function deriveNextToken(input: {
    readonly familyId: string;
    readonly generation: number;
    readonly presentedToken: string;
  }): DerivedRefreshToken {
    return deriveWithKey(
      activeKey,
      input.familyId,
      input.generation,
      input.presentedToken,
    );
  }

  function classify(input: RefreshRotationClassifyInput): RefreshRotationVerdict {
    const { presentedToken, state } = input;
    const nowMs = input.nowMs ?? now();

    if (state.revoked) {
      return { status: 'invalid', reason: 'revoked' };
    }
    if (
      state.expiresAtMs !== null &&
      state.expiresAtMs !== undefined &&
      nowMs >= state.expiresAtMs
    ) {
      return { status: 'invalid', reason: 'expired' };
    }
    if (typeof presentedToken !== 'string' || presentedToken.length === 0) {
      return { status: 'invalid', reason: 'token_mismatch' };
    }
    if (!isPositiveSafeInteger(state.generation)) {
      return { status: 'invalid', reason: 'token_mismatch' };
    }

    const presentedHash = hash(presentedToken);
    if (secretsEqual(presentedHash, state.currentTokenHash)) {
      const nextGeneration = state.generation + 1;
      const next = deriveWithKey(
        activeKey,
        state.familyId,
        nextGeneration,
        presentedToken,
      );
      return {
        status: 'rotated',
        nextToken: next.token,
        nextTokenHash: next.tokenHash,
        nextGeneration,
        rotatedAtMs: nowMs,
      };
    }

    if (
      typeof state.previousTokenHash === 'string' &&
      state.previousTokenHash.length > 0 &&
      secretsEqual(presentedHash, state.previousTokenHash)
    ) {
      const rotatedAt = state.rotatedAtMs;
      const withinWindow =
        rotatedAt !== null &&
        rotatedAt !== undefined &&
        replayWindowMs > 0 &&
        nowMs >= rotatedAt &&
        nowMs - rotatedAt <= replayWindowMs;

      if (!withinWindow) {
        return {
          status: 'reused_theft',
          familyId: state.familyId,
          generation: state.generation,
        };
      }

      if (state.generation < 2) {
        return { status: 'invalid', reason: 'key_mismatch' };
      }

      // Reconstruct the exact idempotent current token across active and previous secrets.
      const fromActive = deriveWithKey(
        activeKey,
        state.familyId,
        state.generation,
        presentedToken,
      );
      if (secretsEqual(fromActive.tokenHash, state.currentTokenHash)) {
        return {
          status: 'replayed_in_window',
          currentToken: fromActive.token,
          currentTokenHash: state.currentTokenHash,
          generation: state.generation,
          keyRotated: false,
        };
      }
      for (const prevKey of previousKeys) {
        const fromPrev = deriveWithKey(
          prevKey,
          state.familyId,
          state.generation,
          presentedToken,
        );
        if (secretsEqual(fromPrev.tokenHash, state.currentTokenHash)) {
          return {
            status: 'replayed_in_window',
            currentToken: fromPrev.token,
            currentTokenHash: state.currentTokenHash,
            generation: state.generation,
            keyRotated: true,
          };
        }
      }
      return { status: 'invalid', reason: 'key_mismatch' };
    }

    return { status: 'invalid', reason: 'token_mismatch' };
  }

  return {
    issueFamily,
    hash,
    deriveNextToken,
    classify,
  };
}
