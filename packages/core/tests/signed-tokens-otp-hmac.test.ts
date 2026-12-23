import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { createHmacRequestSigner } from '../src/server/security/hmac-request';
import type { HmacRequestHeaderPrecheckReason } from '../src/server/security/hmac-request-types';
import {
  createOneTimeCodeCodec,
  generateOneTimeCode,
} from '../src/server/security/one-time-code';
import { createReplayGuard } from '../src/server/security/replay-guard';
import {
  createSignedTokenCodec,
  defineSignedCookie,
} from '../src/server/security/signed-token';

const SECRET_A = '1'.repeat(32);
const SECRET_B = '2'.repeat(32);

describe('createSignedTokenCodec and defineSignedCookie', () => {
  const PayloadSchema = z.object({ userId: z.string(), scope: z.string() }).strict();

  test('signs, verifies, rotates secrets, and rejects tamper, downgrade, expiry, and cross-purpose reuse', () => {
    let clockMs = 1_700_000_000_000;
    const codecA = createSignedTokenCodec({
      purpose: 'share-grant',
      schema: PayloadSchema,
      secret: SECRET_A,
      ttlSeconds: 60,
      maxTokenBytes: 4096,
      clockSkewSeconds: 2,
      now: () => clockMs,
    });

    const token = codecA.sign({ userId: 'u1', scope: 'read' });
    expect(token.startsWith('v1.')).toBe(true);
    const verified = codecA.verify(token);
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.payload).toEqual({ userId: 'u1', scope: 'read' });
      expect(verified.rotated).toBe(false);
    }

    // Tamper version prefix -> unsupported_version.
    expect(codecA.verify(`v2.${token.slice(3)}`)).toEqual({
      ok: false,
      reason: 'unsupported_version',
    });

    // Verify-before-parse: malformed non-JSON payload with a forged MAC returns invalid_signature
    // and never invokes the Zod schema.
    const parts = token.split('.');
    let schemaParseCalls = 0;
    const spiedCodec = createSignedTokenCodec({
      purpose: 'share-grant',
      schema: PayloadSchema.refine(() => {
        schemaParseCalls += 1;
        return true;
      }),
      secret: SECRET_A,
      ttlSeconds: 60,
      maxTokenBytes: 256,
      clockSkewSeconds: 5,
      now: () => clockMs,
    });
    const malformedB64 = Buffer.from('{not-json', 'utf8').toString('base64url');
    expect(spiedCodec.verify(`${parts[0]}.${malformedB64}.${parts[2]}`)).toEqual({
      ok: false,
      reason: 'invalid_signature',
    });
    expect(schemaParseCalls).toBe(0);

    // maxTokenBytes cap rejects oversized tokens on sign and verify.
    expect(() => spiedCodec.sign({ userId: 'u'.repeat(300), scope: 'read' })).toThrow(
      RangeError,
    );
    expect(spiedCodec.verify(`v1.${'A'.repeat(300)}.${parts[2]}`)).toEqual({
      ok: false,
      reason: 'malformed',
    });

    // Cross-purpose reuse fails cryptographically.
    const otherPurpose = createSignedTokenCodec({
      purpose: 'other-grant',
      schema: PayloadSchema,
      secret: SECRET_A,
      ttlSeconds: 60,
      now: () => clockMs,
    });
    expect(otherPurpose.verify(token)).toEqual({
      ok: false,
      reason: 'invalid_signature',
    });

    // Rotation via previousSecrets accepts with rotated: true.
    const codecB = createSignedTokenCodec({
      purpose: 'share-grant',
      schema: PayloadSchema,
      secret: SECRET_B,
      previousSecrets: [SECRET_A],
      ttlSeconds: 60,
      clockSkewSeconds: 5,
      now: () => clockMs,
    });
    const rotated = codecB.verify(token);
    expect(rotated.ok).toBe(true);
    if (rotated.ok) {
      expect(rotated.rotated).toBe(true);
      expect(rotated.payload).toEqual({ userId: 'u1', scope: 'read' });
    }

    // Positive clockSkewSeconds admits token slightly past exp (63s vs 60s + 5s skew),
    // while codecA (0s skew) already rejects it as expired; past 66s both reject.
    clockMs += 63_000;
    expect(codecA.verify(token)).toEqual({ ok: false, reason: 'expired' });
    expect(codecB.verify(token).ok).toBe(true);
    clockMs += 3_000;
    expect(codecB.verify(token)).toEqual({ ok: false, reason: 'expired' });
  });

  test('defineSignedCookie binds cookie name into HKDF, rejects duplicates, and enforces __Host- invariants', () => {
    const cookieOne = defineSignedCookie({
      name: '__Host-session_grant',
      purpose: 'grant',
      schema: z.object({ sid: z.string() }),
      secret: SECRET_A,
      ttlSeconds: 300,
      secure: true,
      path: '/',
      sameSite: 'Lax',
    });
    const cookieTwo = defineSignedCookie({
      name: '__Host-other_grant',
      purpose: 'grant',
      schema: z.object({ sid: z.string() }),
      secret: SECRET_A,
      ttlSeconds: 300,
      secure: true,
      path: '/',
      sameSite: 'Lax',
    });

    const setHeader = cookieOne.set({ sid: 'abc' });
    expect(setHeader).toContain('__Host-session_grant=');
    expect(setHeader).toContain('HttpOnly');
    expect(setHeader).toContain('Secure');
    expect(setHeader).toContain('Max-Age=300');

    const rawValue = setHeader.split(';')[0]?.split('=').slice(1).join('=') ?? '';
    const validReq = new Request('https://app.test/', {
      headers: { cookie: `__Host-session_grant=${rawValue}` },
    });
    expect(cookieOne.get(validReq)).toEqual({ sid: 'abc' });

    // Swapping cookie value across cookie names fails verification even with same secret & purpose.
    const swappedReq = new Request('https://app.test/', {
      headers: { cookie: `__Host-other_grant=${rawValue}` },
    });
    expect(cookieTwo.verify(swappedReq)).toEqual({
      ok: false,
      reason: 'invalid_signature',
    });

    // Duplicate cookies are rejected by default.
    const dupReq = new Request('https://app.test/', {
      headers: { cookie: `__Host-session_grant=stale; __Host-session_grant=${rawValue}` },
    });
    expect(cookieOne.verify(dupReq)).toEqual({ ok: false, reason: 'missing' });

    expect(cookieOne.clear()).toContain('Max-Age=0');
  });
});

describe('generateOneTimeCode and createOneTimeCodeCodec', () => {
  test('generates numeric and unambiguous alphanumeric pairing codes and verifies with secret rotation', () => {
    const numeric = generateOneTimeCode({ format: 'numeric', length: 6 });
    expect(/^\d{6}$/.test(numeric)).toBe(true);

    const pairing = generateOneTimeCode({
      format: 'alphanumeric',
      length: 8,
      groupSize: 4,
      separator: '-',
    });
    expect(
      /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/.test(
        pairing,
      ),
    ).toBe(true);

    const codecA = createOneTimeCodeCodec({
      purpose: 'email-otp',
      secret: SECRET_A,
      format: 'alphanumeric',
      length: 8,
      groupSize: 4,
      separator: '-',
    });
    const issued = codecA.issue('user@example.com');
    expect(codecA.verify('user@example.com', issued.code, issued.digest)).toBe(true);
    expect(
      codecA.verify(
        'user@example.com',
        issued.code.toLowerCase().replace('-', ''),
        issued.digest,
      ),
    ).toBe(true);
    expect(codecA.verify('other@example.com', issued.code, issued.digest)).toBe(false);
    expect(codecA.verify('user@example.com', `${issued.code}!`, issued.digest)).toBe(
      false,
    );

    const codecB = createOneTimeCodeCodec({
      purpose: 'email-otp',
      secret: SECRET_B,
      previousSecrets: [SECRET_A],
      format: 'alphanumeric',
      length: 8,
      groupSize: 4,
      separator: '-',
    });
    expect(codecB.verify('user@example.com', issued.code, issued.digest)).toBe(true);

    // Negative controls: length < 6, non-ASCII/control separator, numeric letter rejection, cross-purpose isolation.
    expect(() => generateOneTimeCode({ format: 'numeric', length: 5 })).toThrow(
      RangeError,
    );
    expect(() =>
      generateOneTimeCode({
        format: 'alphanumeric',
        length: 8,
        groupSize: 4,
        separator: '\t',
      }),
    ).toThrow(TypeError);
    expect(() =>
      generateOneTimeCode({
        format: 'alphanumeric',
        length: 8,
        groupSize: 4,
        separator: '—',
      }),
    ).toThrow(TypeError);
    const numCodec = createOneTimeCodeCodec({
      purpose: 'sms-otp',
      secret: SECRET_A,
      format: 'numeric',
      length: 6,
    });
    const numIssued = numCodec.issue('u1');
    expect(numCodec.verify('u1', 'ABCDEF', numIssued.digest)).toBe(false);
    const otherPurposeCodec = createOneTimeCodeCodec({
      purpose: 'other-otp',
      secret: SECRET_A,
      format: 'numeric',
      length: 6,
    });
    expect(otherPurposeCodec.verify('u1', numIssued.code, numIssued.digest)).toBe(false);
  });
});

describe('createHmacRequestSigner and createReplayGuard', () => {
  test('signs and verifies channel HTTP requests including per-request nonce, query string, key rotation, header precheck before body read, and fail-closed ReplayGuard', async () => {
    const clockMs = 1_700_000_000_000;
    const guard = createReplayGuard({
      maxEntries: 64,
      ttlMs: 600_000,
      now: () => clockMs,
    });
    const signerA = createHmacRequestSigner({
      channel: 'peer-sync',
      secret: SECRET_A,
      keyId: 'k1',
      maxSkewMs: 300_000,
      headers: {
        timestamp: 'x-peer-ts',
        nonce: 'x-peer-nonce',
        signature: 'x-peer-sig',
        keyId: 'x-peer-kid',
      },
      replayGuard: guard,
      now: () => clockMs,
    });

    // Two legitimate identical requests within the same second receive distinct CSPRNG nonces
    // and both verify cleanly, while replaying the first header set is rejected as `replayed`.
    const statusH1 = signerA.sign({ method: 'GET', path: '/status' });
    const statusH2 = signerA.sign({ method: 'GET', path: '/status' });
    expect(statusH1['x-peer-nonce']).toBeDefined();
    expect(statusH2['x-peer-nonce']).toBeDefined();
    expect(statusH1['x-peer-nonce']).not.toBe(statusH2['x-peer-nonce']);
    expect(signerA.verify({ method: 'GET', path: '/status', headers: statusH1 }).ok).toBe(
      true,
    );
    expect(signerA.verify({ method: 'GET', path: '/status', headers: statusH2 }).ok).toBe(
      true,
    );
    expect(signerA.verify({ method: 'GET', path: '/status', headers: statusH1 })).toEqual(
      {
        ok: false,
        reason: 'replayed',
      },
    );
    guard.clear();

    const body = JSON.stringify({ event: 'ping' });
    const headers = signerA.sign({ method: 'POST', path: '/v1/events?batch=7', body });
    expect(headers['x-peer-kid']).toBe('k1');
    expect(headers['x-peer-nonce']).toMatch(/^[0-9a-f]{32}$/);

    // Mutated query string or mutated nonce must fail signature verification.
    expect(
      signerA.verify({
        method: 'POST',
        path: '/v1/events?batch=8',
        body,
        headers,
      }),
    ).toEqual({ ok: false, reason: 'invalid_signature' });
    expect(
      signerA.verify({
        method: 'POST',
        path: '/v1/events?batch=7',
        body,
        headers: { ...headers, 'x-peer-nonce': 'a'.repeat(32) },
      }),
    ).toEqual({ ok: false, reason: 'invalid_signature' });
    expect(
      signerA.verify({
        method: 'POST',
        path: '/v1/events?batch=7',
        body,
        headers: { ...headers, 'x-peer-nonce': 'short' },
      }),
    ).toEqual({ ok: false, reason: 'malformed_nonce' });

    // Unverified attempts must NOT populate replay guard.
    expect(guard.size()).toBe(0);

    // precheckHeaders validates presence, timestamp, skew, nonce, signature shape, and kid.
    expect(signerA.precheckHeaders(headers)).toEqual({
      ok: true,
      timestampSec: Math.floor(clockMs / 1000),
      nonce: headers['x-peer-nonce'] ?? '',
      keyId: 'k1',
    });
    expect(signerA.precheckHeaders({})).toEqual({ ok: false, reason: 'missing_headers' });

    // verifyRequest MUST reject invalid headers BEFORE reading a single byte of request.body.
    const makeStreamRequest = (hdrs: Record<string, string>) => {
      let pullCalls = 0;
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            pullCalls += 1;
            controller.enqueue(new TextEncoder().encode('should-never-be-read'));
            controller.close();
          },
        },
        { highWaterMark: 0 },
      );
      return {
        request: new Request('https://peer.test/v1/events?batch=7', {
          method: 'POST',
          headers: hdrs,
          body: stream,
        }),
        getPullCalls: () => pullCalls,
      };
    };

    const badHeaderCases: Array<{
      headers: Record<string, string>;
      expected: HmacRequestHeaderPrecheckReason;
    }> = [
      { headers: {}, expected: 'missing_headers' },
      { headers: { ...headers, 'x-peer-ts': 'bad' }, expected: 'malformed_timestamp' },
      {
        headers: {
          ...headers,
          'x-peer-ts': String(Math.floor((clockMs - 301_000) / 1000)),
        },
        expected: 'expired',
      },
      {
        headers: { ...headers, 'x-peer-nonce': 'too-short' },
        expected: 'malformed_nonce',
      },
      { headers: { ...headers, 'x-peer-sig': 'not-hex' }, expected: 'invalid_signature' },
      { headers: { ...headers, 'x-peer-kid': 'k99' }, expected: 'unknown_key' },
    ];
    for (const c of badHeaderCases) {
      const probe = makeStreamRequest(c.headers);
      expect(await signerA.verifyRequest(probe.request, { maxBodyBytes: 1024 })).toEqual({
        ok: false,
        reason: c.expected,
      });
      expect(probe.getPullCalls()).toBe(0);
      expect(probe.request.bodyUsed).toBe(false);
    }

    // Valid request passes once and rejects immediate replay.
    const req = new Request('https://peer.test/v1/events?batch=7', {
      method: 'POST',
      headers,
      body,
    });
    const first = await signerA.verifyRequest(req);
    expect(first).toEqual({
      ok: true,
      timestampSec: Math.floor(clockMs / 1000),
      nonce: headers['x-peer-nonce'] ?? '',
      keyId: 'k1',
      rotated: false,
    });
    expect(guard.size()).toBe(1);

    const replay = signerA.verify({
      method: 'POST',
      path: '/v1/events?batch=7',
      body,
      headers,
    });
    expect(replay).toEqual({ ok: false, reason: 'replayed' });

    // Rotation via previousKeys with kid matching and strict rejection of unknown kid.
    const signerB = createHmacRequestSigner({
      channel: 'peer-sync',
      secret: SECRET_B,
      keyId: 'k2',
      previousKeys: [{ keyId: 'k1', secret: SECRET_A }],
      maxSkewMs: 300_000,
      headers: {
        timestamp: 'x-peer-ts',
        nonce: 'x-peer-nonce',
        signature: 'x-peer-sig',
        keyId: 'x-peer-kid',
      },
      now: () => clockMs,
    });
    const verifiedRotated = signerB.verify({
      method: 'POST',
      path: '/v1/events?batch=7',
      body,
      headers,
    });
    expect(verifiedRotated).toEqual({
      ok: true,
      timestampSec: Math.floor(clockMs / 1000),
      nonce: headers['x-peer-nonce'] ?? '',
      keyId: 'k1',
      rotated: true,
    });
    expect(
      signerB.verify({
        method: 'POST',
        path: '/v1/events?batch=7',
        body,
        headers: { ...headers, 'x-peer-kid': 'k99' },
      }),
    ).toEqual({ ok: false, reason: 'unknown_key' });

    // ReplayGuard with ttlMs < 2 * maxSkewMs is refused fail-closed at construction.
    const shortGuard = createReplayGuard({ maxEntries: 16, ttlMs: 100_000 });
    expect(() =>
      createHmacRequestSigner({
        channel: 'peer-sync',
        secret: SECRET_A,
        maxSkewMs: 300_000,
        replayGuard: shortGuard,
      }),
    ).toThrow(RangeError);

    // Negative controls: body_too_large, expired (past & future), malformed_timestamp, cross-channel isolation,
    // fail-closed ReplayGuard capacity (default onFull: 'reject'), and opt-in onFull: 'evict'.
    const bigBody = 'x'.repeat(256);
    const bigHeaders = signerB.sign({ method: 'POST', path: '/big', body: bigBody });
    expect(
      await signerB.verifyRequest(
        new Request('https://peer.test/big', {
          method: 'POST',
          headers: bigHeaders,
          body: bigBody,
        }),
        { maxBodyBytes: 64 },
      ),
    ).toEqual({ ok: false, reason: 'body_too_large' });

    const pastHeaders = signerB.sign({
      method: 'POST',
      path: '/old',
      body: '',
      timestampSec: Math.floor((clockMs - 301_000) / 1000),
    });
    expect(
      signerB.verify({ method: 'POST', path: '/old', body: '', headers: pastHeaders }),
    ).toEqual({
      ok: false,
      reason: 'expired',
    });
    const futureHeaders = signerB.sign({
      method: 'POST',
      path: '/future',
      body: '',
      timestampSec: Math.floor((clockMs + 301_000) / 1000),
    });
    expect(
      signerB.verify({
        method: 'POST',
        path: '/future',
        body: '',
        headers: futureHeaders,
      }),
    ).toEqual({ ok: false, reason: 'expired' });
    expect(
      signerB.verify({
        method: 'POST',
        path: '/old',
        body: '',
        headers: { ...pastHeaders, 'x-peer-ts': 'not-a-timestamp' },
      }),
    ).toEqual({ ok: false, reason: 'malformed_timestamp' });
    expect(() => signerB.sign({ method: 'GET', path: '/x', nonce: 'bad' })).toThrow(
      TypeError,
    );

    const otherChannel = createHmacRequestSigner({
      channel: 'other-channel',
      secret: SECRET_B,
      keyId: 'k2',
      headers: {
        timestamp: 'x-peer-ts',
        nonce: 'x-peer-nonce',
        signature: 'x-peer-sig',
        keyId: 'x-peer-kid',
      },
      now: () => clockMs,
    });
    expect(
      otherChannel.verify({
        method: 'POST',
        path: '/big',
        body: bigBody,
        headers: bigHeaders,
      }),
    ).toEqual({ ok: false, reason: 'invalid_signature' });

    // Default ReplayGuard is fail-closed (onFull: 'reject'): never evicts live entries!
    let guardNow = 10_000;
    const rejectGuard = createReplayGuard({
      maxEntries: 2,
      ttlMs: 1_000,
      now: () => guardNow,
    });
    expect(rejectGuard.consume('a')).toBe('accepted');
    expect(rejectGuard.consume('a')).toBe('replayed');
    expect(rejectGuard.consume('b')).toBe('accepted');
    expect(rejectGuard.consume('c')).toBe('capacity_exceeded');
    // 'a' must still be tracked (not evicted!) so replaying it still returns 'replayed'.
    expect(rejectGuard.consume('a')).toBe('replayed');
    expect(rejectGuard.size()).toBe(2);
    guardNow += 1_001;
    expect(rejectGuard.consume('c')).toBe('accepted');

    // HmacRequestSigner surfaces capacity_exceeded as `replay_capacity`.
    const tinyGuard = createReplayGuard({
      maxEntries: 1,
      ttlMs: 600_000,
      onFull: 'reject',
      now: () => clockMs,
    });
    const cappedSigner = createHmacRequestSigner({
      channel: 'capped',
      secret: SECRET_A,
      maxSkewMs: 300_000,
      replayGuard: tinyGuard,
      now: () => clockMs,
    });
    const ch1 = cappedSigner.sign({ method: 'GET', path: '/one' });
    const ch2 = cappedSigner.sign({ method: 'GET', path: '/two' });
    expect(cappedSigner.verify({ method: 'GET', path: '/one', headers: ch1 }).ok).toBe(
      true,
    );
    expect(cappedSigner.verify({ method: 'GET', path: '/two', headers: ch2 })).toEqual({
      ok: false,
      reason: 'replay_capacity',
    });
    expect(cappedSigner.verify({ method: 'GET', path: '/one', headers: ch1 })).toEqual({
      ok: false,
      reason: 'replayed',
    });

    // Opt-in onFull: 'evict' evicts the oldest entry when full.
    let evictNow = 10_000;
    const evictGuard = createReplayGuard({
      maxEntries: 2,
      ttlMs: 1_000,
      onFull: 'evict',
      now: () => evictNow,
    });
    expect(evictGuard.consume('a')).toBe('accepted');
    expect(evictGuard.consume('b')).toBe('accepted');
    expect(evictGuard.consume('c')).toBe('accepted');
    expect(evictGuard.has('a')).toBe(false);
    expect(evictGuard.size()).toBe(2);
    evictNow += 1_001;
    expect(evictGuard.consume('c')).toBe('accepted');
  });
});
