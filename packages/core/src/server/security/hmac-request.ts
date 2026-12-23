/**
 * Channel-isolated HTTP HMAC-SHA256 request signing and verification with
 * HKDF key derivation (`<channel>/v1`), per-request 128-bit CSPRNG nonces,
 * key rotation (`previousKeys` + optional `kid` header), header prechecking
 * before reading bodies, and a bounded in-memory `ReplayGuard`.
 */
import { randomBytes } from 'node:crypto';
import { concatChunks, readBoundedChunks } from '../../internal/bounded-body';
import { assertTimerMs } from '../../internal/deadline';
import {
  assertNonNegativeSafeInteger,
  assertPositiveSafeInteger,
} from '../../internal/positive-integer';
import { secretsEqual } from '../../internal/secret-equal';
import { DEFAULT_REQUEST_BODY_BYTES } from '../request-body';
import {
  assertKeyId,
  assertSafeLabel,
  deriveHkdfKey,
  hmacSha256Hex,
  normalizeSecretBytes,
  shaDigestHex,
} from './crypto-shared';
import type {
  HmacRequestHeaderPrecheckReason,
  HmacRequestHeaderPrecheckResult,
  HmacRequestSigner,
  HmacRequestSignerConfig,
  HmacRequestSignInput,
  HmacRequestVerifyInput,
  HmacRequestVerifyResult,
} from './hmac-request-types';
import type { ReplayGuard } from './replay-guard';

const PRIMITIVE_TAG = 'stitchkit:hmac-request:v1';
const DEFAULT_MAX_SKEW_MS = 300_000;
const NONCE_BYTES = 16;
const TIMESTAMP_PATTERN = /^\d{1,16}$/;
const NONCE_PATTERN = /^[A-Za-z0-9._-]{16,128}$/;
const SIGNATURE_HEX_PATTERN = /^[0-9a-f]{64}$/;
const METHOD_PATTERN = /^[A-Z]{1,16}$/;

const DEFAULT_TIMESTAMP_HEADER = 'x-stitch-timestamp';
const DEFAULT_NONCE_HEADER = 'x-stitch-nonce';
const DEFAULT_SIGNATURE_HEADER = 'x-stitch-signature';
const DEFAULT_KEY_ID_HEADER = 'x-stitch-key-id';

const encoder = new TextEncoder();

interface DerivedHmacKey {
  readonly keyId: string | undefined;
  readonly key: Uint8Array;
  readonly rotated: boolean;
}

interface ResolvedHmacContext {
  readonly channel: string;
  readonly maxSkewMs: number;
  readonly timestampHeader: string;
  readonly nonceHeader: string;
  readonly signatureHeader: string;
  readonly keyIdHeader: string;
  readonly activeEntry: DerivedHmacKey;
  readonly keys: readonly DerivedHmacKey[];
  readonly replayGuard: ReplayGuard | undefined;
  readonly now: () => number;
}

type InternalPrecheck =
  | {
      readonly ok: true;
      readonly rawTs: string;
      readonly timestampSec: number;
      readonly nonce: string;
      readonly rawSig: string;
      readonly keyId: string | undefined;
      readonly candidates: readonly DerivedHmacKey[];
      readonly nowMs: number;
    }
  | {
      readonly ok: false;
      readonly reason: HmacRequestHeaderPrecheckReason;
    };

function readHeader(
  headers: Headers | Readonly<Record<string, string | undefined>>,
  name: string,
): string | null {
  if (headers instanceof Headers) {
    return headers.get(name);
  }
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target && typeof v === 'string') {
      return v;
    }
  }
  return null;
}

function toBodyBytes(body: string | Uint8Array | null | undefined): Uint8Array {
  if (body === null || body === undefined) return new Uint8Array(0);
  if (typeof body === 'string') return encoder.encode(body);
  return body;
}

function normalizeMethodAndPath(
  method: string,
  path: string,
): { readonly upperMethod: string; readonly path: string } {
  const upperMethod = method.toUpperCase();
  if (!METHOD_PATTERN.test(upperMethod)) {
    throw new TypeError(`[stitchkit] invalid HTTP method ${JSON.stringify(method)}`);
  }
  if (
    !path.startsWith('/') ||
    path.includes('\r') ||
    path.includes('\n') ||
    path.includes('\0')
  ) {
    throw new TypeError(
      '[stitchkit] HMAC request path must start with "/" without control characters',
    );
  }
  return { upperMethod, path };
}

function canonicalString(
  timestampStr: string,
  nonce: string,
  method: string,
  path: string,
  body: Uint8Array,
): string {
  const normalized = normalizeMethodAndPath(method, path);
  const bodyHash = shaDigestHex('sha256', body);
  return `${timestampStr}\n${nonce}\n${normalized.upperMethod}\n${normalized.path}\n${bodyHash}`;
}

function deriveHmacKeys(
  config: HmacRequestSignerConfig,
  channel: string,
): { readonly activeEntry: DerivedHmacKey; readonly keys: readonly DerivedHmacKey[] } {
  const activeKeyId =
    config.keyId !== undefined
      ? assertKeyId(config.keyId, 'HmacRequestSignerConfig.keyId')
      : undefined;
  const hkdfInfo = `${channel}/v1`;
  const activeEntry: DerivedHmacKey = {
    keyId: activeKeyId,
    key: deriveHkdfKey(
      normalizeSecretBytes(config.secret, 'HmacRequestSignerConfig.secret'),
      PRIMITIVE_TAG,
      hkdfInfo,
      32,
    ),
    rotated: false,
  };
  const keys: DerivedHmacKey[] = [activeEntry];
  const seenKeyIds = new Set<string>(activeKeyId ? [activeKeyId] : []);

  for (const [index, entry] of (config.previousKeys ?? []).entries()) {
    const prevId =
      entry.keyId !== undefined
        ? assertKeyId(entry.keyId, `HmacRequestSignerConfig.previousKeys[${index}].keyId`)
        : undefined;
    if (prevId !== undefined) {
      if (seenKeyIds.has(prevId)) {
        throw new Error(
          `[stitchkit] HmacRequestSignerConfig has duplicate keyId "${prevId}"`,
        );
      }
      seenKeyIds.add(prevId);
    }
    keys.push({
      keyId: prevId,
      key: deriveHkdfKey(
        normalizeSecretBytes(
          entry.secret,
          `HmacRequestSignerConfig.previousKeys[${index}].secret`,
        ),
        PRIMITIVE_TAG,
        hkdfInfo,
        32,
      ),
      rotated: true,
    });
  }
  return { activeEntry, keys };
}

function precheckHeadersInternal(
  ctx: ResolvedHmacContext,
  headers: Headers | Readonly<Record<string, string | undefined>>,
): InternalPrecheck {
  const rawTs = readHeader(headers, ctx.timestampHeader)?.trim() ?? null;
  const rawNonce = readHeader(headers, ctx.nonceHeader)?.trim() ?? null;
  const rawSig = readHeader(headers, ctx.signatureHeader)?.trim() ?? null;
  const rawKid = readHeader(headers, ctx.keyIdHeader)?.trim() ?? null;
  if (!rawTs || !rawNonce || !rawSig) {
    return { ok: false, reason: 'missing_headers' };
  }
  if (!TIMESTAMP_PATTERN.test(rawTs)) {
    return { ok: false, reason: 'malformed_timestamp' };
  }
  const timestampSec = Number(rawTs);
  if (!Number.isSafeInteger(timestampSec)) {
    return { ok: false, reason: 'malformed_timestamp' };
  }
  const nowMs = ctx.now();
  if (Math.abs(nowMs - timestampSec * 1000) > ctx.maxSkewMs) {
    return { ok: false, reason: 'expired' };
  }
  if (!NONCE_PATTERN.test(rawNonce)) {
    return { ok: false, reason: 'malformed_nonce' };
  }
  if (!SIGNATURE_HEX_PATTERN.test(rawSig)) {
    return { ok: false, reason: 'invalid_signature' };
  }

  let candidates: readonly DerivedHmacKey[];
  let keyId: string | undefined;
  if (rawKid !== null && rawKid.length > 0) {
    const matchedByKid = ctx.keys.filter((entry) => entry.keyId === rawKid);
    if (matchedByKid.length === 0) {
      return { ok: false, reason: 'unknown_key' };
    }
    candidates = matchedByKid;
    keyId = rawKid;
  } else {
    candidates = ctx.keys;
  }

  return {
    ok: true,
    rawTs,
    timestampSec,
    nonce: rawNonce,
    rawSig,
    keyId,
    candidates,
    nowMs,
  };
}

function verifyAfterPrecheck(
  ctx: ResolvedHmacContext,
  checked: Extract<InternalPrecheck, { readonly ok: true }>,
  method: string,
  path: string,
  bodyBytes: Uint8Array,
): HmacRequestVerifyResult {
  let payload: string;
  try {
    payload = canonicalString(checked.rawTs, checked.nonce, method, path, bodyBytes);
  } catch {
    return { ok: false, reason: 'invalid_signature' };
  }

  let matchedKey: DerivedHmacKey | undefined;
  for (const candidate of checked.candidates) {
    const expected = hmacSha256Hex(candidate.key, payload);
    if (secretsEqual(checked.rawSig, expected)) {
      matchedKey = candidate;
      break;
    }
  }
  if (!matchedKey) {
    return { ok: false, reason: 'invalid_signature' };
  }

  // Only record verified signatures in the replay guard (prevents unauthenticated flood).
  if (ctx.replayGuard) {
    const replayKey = shaDigestHex(
      'sha256',
      `${ctx.channel}\0${checked.rawTs}\0${checked.nonce}\0${checked.rawSig}`,
    );
    const remainingSkewMs =
      Math.max(0, checked.timestampSec * 1000 + ctx.maxSkewMs - checked.nowMs) + 1_000;
    const replayOutcome = ctx.replayGuard.consume(replayKey, remainingSkewMs);
    if (replayOutcome === 'replayed') {
      return { ok: false, reason: 'replayed' };
    }
    if (replayOutcome === 'capacity_exceeded') {
      return { ok: false, reason: 'replay_capacity' };
    }
  }

  return {
    ok: true,
    timestampSec: checked.timestampSec,
    nonce: checked.nonce,
    ...(matchedKey.keyId !== undefined ? { keyId: matchedKey.keyId } : {}),
    rotated: matchedKey.rotated,
  };
}

/**
 * Create a channel-scoped HTTP HMAC-SHA256 request signer and verifier with
 * HKDF key derivation (`<channel>/v1`), per-request 128-bit CSPRNG nonces,
 * key rotation, body-free header prechecking, and optional replay protection.
 */
export function createHmacRequestSigner(
  config: HmacRequestSignerConfig,
): HmacRequestSigner {
  const channel = assertSafeLabel(config.channel, 'HmacRequestSignerConfig.channel');
  const maxSkewMs = config.maxSkewMs ?? DEFAULT_MAX_SKEW_MS;
  assertTimerMs('HmacRequestSignerConfig.maxSkewMs', maxSkewMs);

  if (config.replayGuard && config.replayGuard.ttlMs < maxSkewMs * 2) {
    throw new RangeError(
      `[stitchkit] HmacRequestSignerConfig.replayGuard.ttlMs (${config.replayGuard.ttlMs}) must be at least 2 * maxSkewMs (${maxSkewMs * 2}) to prevent replay-window bypass`,
    );
  }

  const { activeEntry, keys } = deriveHmacKeys(config, channel);
  const ctx: ResolvedHmacContext = {
    channel,
    maxSkewMs,
    timestampHeader: (
      config.headers?.timestamp ?? DEFAULT_TIMESTAMP_HEADER
    ).toLowerCase(),
    nonceHeader: (config.headers?.nonce ?? DEFAULT_NONCE_HEADER).toLowerCase(),
    signatureHeader: (
      config.headers?.signature ?? DEFAULT_SIGNATURE_HEADER
    ).toLowerCase(),
    keyIdHeader: (config.headers?.keyId ?? DEFAULT_KEY_ID_HEADER).toLowerCase(),
    activeEntry,
    keys,
    replayGuard: config.replayGuard,
    now: config.now ?? (() => Date.now()),
  };

  function sign(input: HmacRequestSignInput): Record<string, string> {
    const timestampSec = input.timestampSec ?? Math.floor(ctx.now() / 1000);
    assertNonNegativeSafeInteger(
      '[stitchkit] HmacRequestSignInput.timestampSec',
      timestampSec,
      RangeError,
      { absent: 'refused' },
    );
    const nonce = input.nonce ?? randomBytes(NONCE_BYTES).toString('hex');
    if (typeof nonce !== 'string' || !NONCE_PATTERN.test(nonce)) {
      throw new TypeError(
        '[stitchkit] HmacRequestSignInput.nonce must be 16..128 ASCII characters ([A-Za-z0-9._-])',
      );
    }
    const tsStr = String(timestampSec);
    const payload = canonicalString(
      tsStr,
      nonce,
      input.method,
      input.path,
      toBodyBytes(input.body),
    );
    const signature = hmacSha256Hex(ctx.activeEntry.key, payload);
    return {
      [ctx.timestampHeader]: tsStr,
      [ctx.nonceHeader]: nonce,
      [ctx.signatureHeader]: signature,
      ...(ctx.activeEntry.keyId !== undefined
        ? { [ctx.keyIdHeader]: ctx.activeEntry.keyId }
        : {}),
    };
  }

  function precheckHeaders(
    headers: Headers | Readonly<Record<string, string | undefined>>,
  ): HmacRequestHeaderPrecheckResult {
    const checked = precheckHeadersInternal(ctx, headers);
    if (!checked.ok) {
      return { ok: false, reason: checked.reason };
    }
    return {
      ok: true,
      timestampSec: checked.timestampSec,
      nonce: checked.nonce,
      ...(checked.keyId !== undefined ? { keyId: checked.keyId } : {}),
    };
  }

  function verify(input: HmacRequestVerifyInput): HmacRequestVerifyResult {
    const checked = precheckHeadersInternal(ctx, input.headers);
    if (!checked.ok) {
      return { ok: false, reason: checked.reason };
    }
    return verifyAfterPrecheck(
      ctx,
      checked,
      input.method,
      input.path,
      toBodyBytes(input.body),
    );
  }

  async function verifyRequest(
    request: Request,
    options?: {
      readonly maxBodyBytes?: number;
      readonly body?: string | Uint8Array | null;
    },
  ): Promise<HmacRequestVerifyResult> {
    if (options?.maxBodyBytes !== undefined) {
      assertPositiveSafeInteger(
        'HmacRequestSigner.verifyRequest maxBodyBytes',
        options.maxBodyBytes,
      );
    }
    const url = new URL(request.url, 'http://localhost');
    const path = `${url.pathname}${url.search}`;

    // Precheck headers and request shape BEFORE reading any bytes from `request.body`.
    const checked = precheckHeadersInternal(ctx, request.headers);
    if (!checked.ok) {
      return { ok: false, reason: checked.reason };
    }
    try {
      normalizeMethodAndPath(request.method, path);
    } catch {
      return { ok: false, reason: 'invalid_signature' };
    }

    let bodyBytes: Uint8Array;
    if (options?.body !== undefined) {
      bodyBytes = toBodyBytes(options.body);
    } else if (request.method === 'GET' || request.method === 'HEAD' || !request.body) {
      bodyBytes = new Uint8Array(0);
    } else {
      const maxBytes = options?.maxBodyBytes ?? DEFAULT_REQUEST_BODY_BYTES;
      const bounded = await readBoundedChunks(request.body, {
        maxBytes,
        signal: request.signal,
      });
      if (bounded.kind === 'over-limit') {
        return { ok: false, reason: 'body_too_large' };
      }
      bodyBytes = concatChunks(bounded.chunks, bounded.total);
    }
    return verifyAfterPrecheck(ctx, checked, request.method, path, bodyBytes);
  }

  return { sign, precheckHeaders, verify, verifyRequest };
}
