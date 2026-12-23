import type { SecretInput } from './crypto-shared';
import type { ReplayGuard } from './replay-guard';

/** Previous key accepted during HMAC request rotation. */
export interface PreviousHmacKey {
  /** Optional key identifier matched against the `kid` header when present. */
  readonly keyId?: string;
  /** Retired master secret (at least 32 bytes). */
  readonly secret: SecretInput;
}

/** Custom header names for {@link createHmacRequestSigner}. */
export interface HmacRequestHeaderNames {
  /** Header carrying the Unix timestamp in seconds (default `'x-stitch-timestamp'`). */
  readonly timestamp?: string;
  /** Header carrying the per-request CSPRNG nonce (default `'x-stitch-nonce'`). */
  readonly nonce?: string;
  /** Header carrying the hex HMAC-SHA256 signature (default `'x-stitch-signature'`). */
  readonly signature?: string;
  /** Optional header carrying `keyId` for key rotation (default `'x-stitch-key-id'`). */
  readonly keyId?: string;
}

/** Configuration for {@link createHmacRequestSigner}. */
export interface HmacRequestSignerConfig {
  /** Mandatory channel identifier folded into HKDF as `<channel>/v1`. */
  readonly channel: string;
  /** Active master secret (at least 32 bytes). */
  readonly secret: SecretInput;
  /** Optional active key identifier sent in the `kid` header. */
  readonly keyId?: string;
  /** Optional retired keys accepted during `verify` for zero-downtime node rotation. */
  readonly previousKeys?: readonly PreviousHmacKey[];
  /** Maximum allowed timestamp skew in milliseconds (default 300000 = 5 min). */
  readonly maxSkewMs?: number;
  /** Optional custom header names. */
  readonly headers?: HmacRequestHeaderNames;
  /** Optional replay guard (must retain entries for at least `2 * maxSkewMs`). */
  readonly replayGuard?: ReplayGuard;
  /** Optional millisecond clock for deterministic tests (default `Date.now`). */
  readonly now?: () => number;
}

/** Input passed to {@link HmacRequestSigner.sign}. */
export interface HmacRequestSignInput {
  /** HTTP method (e.g. `'POST'`). */
  readonly method: string;
  /** Request pathname plus query string (e.g. `'/v1/sync?cursor=1'`). */
  readonly path: string;
  /** Request payload bytes or UTF-8 text (defaults to empty). */
  readonly body?: string | Uint8Array | null;
  /** Optional explicit Unix timestamp in seconds (defaults to `Math.floor(now() / 1000)`). */
  readonly timestampSec?: number;
  /** Optional explicit per-request nonce (16..128 ASCII chars; defaults to 128-bit CSPRNG hex). */
  readonly nonce?: string;
}

/** Input passed to {@link HmacRequestSigner.verify}. */
export interface HmacRequestVerifyInput {
  /** HTTP method (e.g. `'POST'`). */
  readonly method: string;
  /** Request pathname plus query string (e.g. `'/v1/sync?cursor=1'`). */
  readonly path: string;
  /** Request payload bytes or UTF-8 text (defaults to empty). */
  readonly body?: string | Uint8Array | null;
  /** Incoming request headers (`Headers` or lowercase/mixed-case plain record). */
  readonly headers: Headers | Readonly<Record<string, string | undefined>>;
}

/** Failure reasons returned by {@link HmacRequestSigner.precheckHeaders}. */
export type HmacRequestHeaderPrecheckReason =
  | 'missing_headers'
  | 'malformed_timestamp'
  | 'malformed_nonce'
  | 'expired'
  | 'unknown_key'
  | 'invalid_signature';

/** Failure reasons returned by {@link HmacRequestSigner.verify} and {@link HmacRequestSigner.verifyRequest}. */
export type HmacRequestRefusalReason =
  | HmacRequestHeaderPrecheckReason
  | 'replayed'
  | 'replay_capacity'
  | 'body_too_large';

/** Outcome returned by {@link HmacRequestSigner.precheckHeaders}. */
export type HmacRequestHeaderPrecheckResult =
  | {
      readonly ok: true;
      readonly timestampSec: number;
      readonly nonce: string;
      readonly keyId?: string;
    }
  | {
      readonly ok: false;
      readonly reason: HmacRequestHeaderPrecheckReason;
    };

/** Verification outcome returned by {@link HmacRequestSigner.verify} and {@link HmacRequestSigner.verifyRequest}. */
export type HmacRequestVerifyResult =
  | {
      readonly ok: true;
      readonly timestampSec: number;
      readonly nonce: string;
      readonly keyId?: string;
      readonly rotated: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: HmacRequestRefusalReason;
    };

/** Channel-isolated HTTP HMAC signer and verifier returned by {@link createHmacRequestSigner}. */
export interface HmacRequestSigner {
  /** Compute authentication headers (timestamp, 128-bit CSPRNG nonce, HMAC signature, optional kid). */
  sign(input: HmacRequestSignInput): Record<string, string>;
  /**
   * Validate HMAC header presence, timestamp syntax and skew, nonce syntax,
   * signature hex shape, and `kid` membership without reading any request body.
   */
  precheckHeaders(
    headers: Headers | Readonly<Record<string, string | undefined>>,
  ): HmacRequestHeaderPrecheckResult;
  /** Verify incoming request headers against method, path+query, body, freshness, and optional replay guard. */
  verify(input: HmacRequestVerifyInput): HmacRequestVerifyResult;
  /**
   * Precheck HMAC headers before touching `request.body`, then read a bounded
   * body (ADR 0340) and verify its HMAC signature.
   */
  verifyRequest(
    request: Request,
    options?: {
      readonly maxBodyBytes?: number;
      readonly body?: string | Uint8Array | null;
    },
  ): Promise<HmacRequestVerifyResult>;
}
