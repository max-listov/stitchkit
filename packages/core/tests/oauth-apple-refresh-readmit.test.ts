import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { exportJWK, exportPKCS8, generateKeyPair, jwtVerify, SignJWT } from 'jose';
import { io as createIoClient } from 'socket.io-client';
import { z } from 'zod';
import { AppleOidcError, createAppleOidcClient } from '../src/entrypoints/apple';
import { createOAuthTransactionCookie } from '../src/server/security/oauth-transaction-cookie';
import { createRefreshRotation } from '../src/server/security/refresh-rotation';
import { createSocketIOServer } from '../src/server/socket-io';
import { instanceOf } from './support/narrow';

const SECRET_A = 'A'.repeat(32);
const SECRET_B = 'B'.repeat(32);

describe('createOAuthTransactionCookie', () => {
  test('mints PKCE S256 signed cookie, sanitizes returnTo, supports SameSite=None, and rejects foreign state/replay', async () => {
    let clockMs = 1_700_000_000_000;
    const tx = createOAuthTransactionCookie({
      cookieName: '__Host-oauth_tx',
      secret: SECRET_A,
      purpose: 'login-tx',
      ttlSeconds: 300,
      defaultReturnTo: '/home',
      contextSchema: z.object({ provider: z.enum(['google', 'apple']) }),
      cookie: { secure: true, sameSite: 'None' },
      now: () => clockMs,
    });

    const started = await tx.begin({
      returnTo: '//evil.test/phish',
      context: { provider: 'apple' },
    });
    expect(started.returnTo).toBe('/home');
    expect(started.codeChallenge).toBeTruthy();
    expect(started.setCookie).toContain('SameSite=None');
    expect(started.setCookie).toContain('Secure');

    const cookiePair = started.setCookie.split(';')[0] ?? '';
    const req = new Request('https://app.test/callback', {
      headers: { cookie: cookiePair },
    });

    // Wrong state fails closed AND returns clearCookie.
    const wrongState = tx.consume(req, 'wrong-state');
    expect(wrongState.ok).toBe(false);
    expect(wrongState.clearCookie).toContain('Max-Age=0');
    if (!wrongState.ok) expect(wrongState.reason).toBe('state_mismatch');

    // Valid state consumes and returns codeVerifier, nonce, returnTo, context, clearCookie.
    const consumed = tx.consume(req, started.state);
    expect(consumed.ok).toBe(true);
    expect(consumed.clearCookie).toContain('Max-Age=0');
    if (consumed.ok) {
      expect(consumed.codeVerifier).toBe(started.codeVerifier);
      expect(consumed.nonce).toBe(started.nonce);
      expect(consumed.returnTo).toBe('/home');
      expect(consumed.context).toEqual({ provider: 'apple' });
    }

    // Expired transaction fails closed.
    clockMs += 301_000;
    const expired = tx.consume(req, started.state);
    expect(expired.ok).toBe(false);
    if (!expired.ok) expect(expired.reason).toBe('expired');

    // SameSite=None without secure and empty/oversized defaultReturnTo throw at construction.
    expect(() =>
      createOAuthTransactionCookie({
        cookieName: 'oauth_tx',
        secret: SECRET_A,
        defaultReturnTo: '',
      }),
    ).toThrow(TypeError);
    expect(() =>
      createOAuthTransactionCookie({
        cookieName: 'oauth_tx',
        secret: SECRET_A,
        defaultReturnTo: `/${'a'.repeat(2049)}`,
      }),
    ).toThrow(TypeError);
    expect(() =>
      createOAuthTransactionCookie({
        cookieName: 'oauth_tx',
        secret: SECRET_A,
        cookie: { sameSite: 'None', secure: false },
      }),
    ).toThrow();

    // Rotation via previousSecrets accepts an in-flight OAuth transaction cookie.
    const rotatedTx = createOAuthTransactionCookie({
      cookieName: '__Host-oauth_tx',
      secret: SECRET_B,
      previousSecrets: [SECRET_A],
      purpose: 'login-tx',
      ttlSeconds: 300,
      defaultReturnTo: '/home',
      contextSchema: z.object({ provider: z.literal('apple') }),
      cookie: { secure: true, sameSite: 'None' },
      now: () => clockMs,
    });
    const inFlight = await tx.begin({
      returnTo: '/settings',
      context: { provider: 'apple' },
    });
    const inFlightVal =
      inFlight.setCookie.split(';')[0]?.split('=').slice(1).join('=') ?? '';
    const rotatedRes = rotatedTx.consume(
      new Request('https://app.test/callback', {
        headers: { cookie: `__Host-oauth_tx=${inFlightVal}` },
      }),
      inFlight.state,
    );
    expect(rotatedRes.ok).toBe(true);
    if (rotatedRes.ok) {
      expect(rotatedRes.rotated).toBe(true);
      expect(rotatedRes.returnTo).toBe('/settings');
    }
  });
});

describe('createAppleOidcClient (stitchkit/apple)', () => {
  test('verifies RS256 ID token with local JWKS, SHA-256 rawNonce, string/boolean claims, generates ES256 client secret, and supports exchange/revoke', async () => {
    const rsa = await generateKeyPair('RS256');
    const pubJwk = await exportJWK(rsa.publicKey);
    pubJwk.kid = 'apple-key-1';
    pubJwk.alg = 'RS256';
    pubJwk.use = 'sig';

    const ec = await generateKeyPair('ES256', { extractable: true });
    const ecPem = await exportPKCS8(ec.privateKey);

    const rawNonce = 'native-ios-nonce-value';
    const hashedNonce = createHash('sha256').update(rawNonce, 'utf8').digest('hex');

    const idToken = await new SignJWT({
      email: 'member@privaterelay.appleid.com',
      email_verified: 'true',
      is_private_email: 'true',
      nonce: hashedNonce,
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'apple-key-1' })
      .setIssuer('https://appleid.apple.com')
      .setSubject('001234.abcdef')
      .setAudience('com.example.app')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(rsa.privateKey);

    const calls: string[] = [];
    const client = createAppleOidcClient({
      audiences: ['com.example.app', 'com.example.web'],
      issuer: 'https://appleid.apple.com',
      allowedAlgorithms: ['RS256'],
      maxTokenAgeSeconds: 600,
      jwksUri: 'https://appleid.apple.com/auth/keys',
      localJwks: { keys: [pubJwk] },
      signing: {
        teamId: 'TEAM123456',
        clientId: 'com.example.web',
        keyId: 'KEY1234567',
        privateKey: ecPem,
        algorithm: 'ES256',
        ttlSeconds: 300,
      },
      tokenEndpoint: 'https://appleid.apple.com/auth/token',
      revokeEndpoint: 'https://appleid.apple.com/auth/revoke',
      timeoutMs: 5_000,
      fetch: async (input, init) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        calls.push(`${init?.method ?? 'GET'} ${url}`);
        if (url.endsWith('/auth/token')) {
          return new Response(
            JSON.stringify({
              access_token: 'apple_access',
              token_type: 'Bearer',
              expires_in: 3600,
              refresh_token: 'apple_refresh',
              id_token: idToken,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(null, { status: 200 });
      },
    });

    const identity = await client.verifyIdToken({ idToken, rawNonce });
    expect(identity.subject).toBe('001234.abcdef');
    expect(identity.email).toBe('member@privaterelay.appleid.com');
    expect(identity.emailVerified).toBe(true);
    expect(identity.isPrivateEmail).toBe(true);
    expect(identity.audience).toBe('com.example.app');

    const expectAppleError = async (
      fn: () => Promise<unknown>,
      code: AppleOidcError['code'],
      retryable: boolean,
    ) => {
      try {
        await fn();
        throw new Error(`expected AppleOidcError(${code})`);
      } catch (err) {
        expect(err).toBeInstanceOf(AppleOidcError);
        expect(instanceOf(err, AppleOidcError).code).toBe(code);
        expect(instanceOf(err, AppleOidcError).retryable).toBe(retryable);
      }
    };

    // Wrong nonce, wrong expectedNonce, missing nonce when required, and both nonces together fail closed.
    await expectAppleError(
      () => client.verifyIdToken({ idToken, rawNonce: 'wrong-nonce' }),
      'INVALID_CREDENTIAL',
      false,
    );
    await expectAppleError(
      () => client.verifyIdToken({ idToken, expectedNonce: 'wrong-expected' }),
      'INVALID_CREDENTIAL',
      false,
    );
    await expectAppleError(
      () =>
        // @ts-expect-error not what the type asks for: the test hands over exactly this
        client.verifyIdToken({
          idToken,
          rawNonce: 'a',
          expectedNonce: 'b',
        }),
      'MISCONFIGURED',
      false,
    );
    const noNonceToken = await new SignJWT({ sub: '001234.abcdef' })
      .setProtectedHeader({ alg: 'RS256', kid: 'apple-key-1' })
      .setIssuer('https://appleid.apple.com')
      .setAudience('com.example.app')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(rsa.privateKey);
    await expectAppleError(
      () => client.verifyIdToken({ idToken: noNonceToken, expectedNonce: 'required' }),
      'INVALID_CREDENTIAL',
      false,
    );

    // Disallowed token algorithm (ES256 token against RS256-only allowlist) fails closed.
    const esToken = await new SignJWT({ sub: '001234.abcdef' })
      .setProtectedHeader({ alg: 'ES256', kid: 'ec-k1' })
      .setIssuer('https://appleid.apple.com')
      .setAudience('com.example.app')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(ec.privateKey);
    await expectAppleError(
      () => client.verifyIdToken({ idToken: esToken }),
      'INVALID_CREDENTIAL',
      false,
    );

    // maxTokenAgeSeconds rejects stale iat even when exp is still valid, past the clock tolerance.
    const oldIat = Math.floor(Date.now() / 1000) - 670;
    const staleToken = await new SignJWT({ sub: '001234.abcdef' })
      .setProtectedHeader({ alg: 'RS256', kid: 'apple-key-1' })
      .setIssuer('https://appleid.apple.com')
      .setAudience('com.example.app')
      .setIssuedAt(oldIat)
      .setExpirationTime('5m')
      .sign(rsa.privateKey);
    await expectAppleError(
      () => client.verifyIdToken({ idToken: staleToken }),
      'INVALID_CREDENTIAL',
      false,
    );

    // Web OIDC expectedNonce direct check works.
    const direct = await client.verifyIdToken({ idToken, expectedNonce: hashedNonce });
    expect(direct.subject).toBe('001234.abcdef');

    // Symmetric/'none' algorithms and >180d client secret TTL are refused with MISCONFIGURED.
    for (const bad of [
      () =>
        createAppleOidcClient({
          audiences: ['com.example.app'],
          allowedAlgorithms: ['HS256'],
        }),
      () =>
        createAppleOidcClient({
          audiences: ['com.example.app'],
          allowedAlgorithms: ['none'],
        }),
      () =>
        createAppleOidcClient({
          audiences: ['com.example.app'],
          signing: {
            teamId: 'TEAM123456',
            clientId: 'com.example.web',
            keyId: 'KEY1234567',
            privateKey: ecPem,
            algorithm: 'HS256',
          },
        }),
      () =>
        createAppleOidcClient({
          audiences: ['com.example.app'],
          signing: {
            teamId: 'TEAM123456',
            clientId: 'com.example.web',
            keyId: 'KEY1234567',
            privateKey: ecPem,
            ttlSeconds: 15_552_001,
          },
        }),
    ]) {
      expect(bad).toThrow(AppleOidcError);
    }

    // Remote JWKS 503 outage classifies as retryable UPSTREAM_UNAVAILABLE (not INVALID_CREDENTIAL).
    const brokenJwksServer = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch() {
        return new Response('unavailable', { status: 503 });
      },
    });
    try {
      const remoteClient = createAppleOidcClient({
        audiences: ['com.example.app'],
        jwksUri: `http://127.0.0.1:${brokenJwksServer.port}/auth/keys`,
        timeoutMs: 2_000,
      });
      await expectAppleError(
        () => remoteClient.verifyIdToken({ idToken }),
        'UPSTREAM_UNAVAILABLE',
        true,
      );
    } finally {
      brokenJwksServer.stop(true);
    }

    // Client secret JWT verifies with EC public key.
    const secretJwt = await client.createClientSecret();
    const verifiedSecret = await jwtVerify(secretJwt, ec.publicKey, {
      issuer: 'TEAM123456',
      subject: 'com.example.web',
      audience: 'https://appleid.apple.com',
      algorithms: ['ES256'],
    });
    expect(verifiedSecret.protectedHeader.kid).toBe('KEY1234567');

    // Exchange & revoke hit Apple endpoints with client_secret.
    const tokens = await client.exchangeAuthorizationCode({ code: 'auth-code-1' });
    expect(tokens.accessToken).toBe('apple_access');
    expect(tokens.refreshToken).toBe('apple_refresh');
    await client.revokeToken({ token: 'apple_refresh', tokenTypeHint: 'refresh_token' });
    expect(calls).toEqual([
      'POST https://appleid.apple.com/auth/token',
      'POST https://appleid.apple.com/auth/revoke',
    ]);
  });
});

describe('createRefreshRotation', () => {
  test('classifies normal rotation, idempotent replay within replayWindowMs (including across previousSecrets), theft outside window, and invalid states', () => {
    let clockMs = 1_700_000_000_000;
    const rotA = createRefreshRotation({
      secret: SECRET_A,
      purpose: 'app-refresh',
      replayWindowMs: 10_000,
      tokenBytes: 32,
      now: () => clockMs,
    });

    const initial = rotA.issueFamily();
    expect(initial.generation).toBe(1);

    // Normal rotation gen 1 -> gen 2.
    const step1 = rotA.classify({
      presentedToken: initial.token,
      state: {
        familyId: 'fam-1',
        generation: 1,
        currentTokenHash: initial.tokenHash,
      },
    });
    expect(step1.status).toBe('rotated');
    if (step1.status !== 'rotated') return;
    expect(step1.nextGeneration).toBe(2);

    const stateAfterStep1 = {
      familyId: 'fam-1',
      generation: 2,
      currentTokenHash: step1.nextTokenHash,
      previousTokenHash: initial.tokenHash,
      rotatedAtMs: step1.rotatedAtMs,
    };

    // Concurrent retry within replayWindowMs returns exact same gen 2 token idempotently.
    clockMs += 5_000;
    const replaySameSecret = rotA.classify({
      presentedToken: initial.token,
      state: stateAfterStep1,
    });
    expect(replaySameSecret).toEqual({
      status: 'replayed_in_window',
      currentToken: step1.nextToken,
      currentTokenHash: step1.nextTokenHash,
      generation: 2,
      keyRotated: false,
    });

    // Secret rotated during replayWindowMs: previousSecrets still reconstructs exact gen 2 token!
    const rotB = createRefreshRotation({
      secret: SECRET_B,
      previousSecrets: [SECRET_A],
      purpose: 'app-refresh',
      replayWindowMs: 10_000,
      now: () => clockMs,
    });
    const replayRotatedSecret = rotB.classify({
      presentedToken: initial.token,
      state: stateAfterStep1,
    });
    expect(replayRotatedSecret).toEqual({
      status: 'replayed_in_window',
      currentToken: step1.nextToken,
      currentTokenHash: step1.nextTokenHash,
      generation: 2,
      keyRotated: true,
    });

    // Replay outside replayWindowMs triggers reused_theft!
    clockMs += 6_000;
    expect(
      rotB.classify({
        presentedToken: initial.token,
        state: stateAfterStep1,
      }),
    ).toEqual({
      status: 'reused_theft',
      familyId: 'fam-1',
      generation: 2,
    });

    // Revoked, expired, token_mismatch, key_mismatch, and replayWindowMs=0 negative controls.
    expect(
      rotB.classify({
        presentedToken: step1.nextToken,
        state: { ...stateAfterStep1, revoked: true },
      }),
    ).toEqual({ status: 'invalid', reason: 'revoked' });
    expect(
      rotB.classify({
        presentedToken: step1.nextToken,
        state: { ...stateAfterStep1, expiresAtMs: clockMs - 1 },
      }),
    ).toEqual({ status: 'invalid', reason: 'expired' });
    expect(
      rotB.classify({
        presentedToken: 'totally-unknown-token',
        state: stateAfterStep1,
      }),
    ).toEqual({ status: 'invalid', reason: 'token_mismatch' });

    // Key mismatch during replayWindowMs (neither current nor previousSecrets matches) returns invalid/key_mismatch.
    const rotUnrelated = createRefreshRotation({
      secret: 'C'.repeat(32),
      purpose: 'app-refresh',
      replayWindowMs: 10_000,
      now: () => step1.rotatedAtMs + 1_000,
    });
    expect(
      rotUnrelated.classify({
        presentedToken: initial.token,
        state: stateAfterStep1,
      }),
    ).toEqual({ status: 'invalid', reason: 'key_mismatch' });

    // replayWindowMs: 0 immediately classifies any previous-token replay as reused_theft.
    const zeroWindow = createRefreshRotation({
      secret: SECRET_A,
      purpose: 'app-refresh',
      replayWindowMs: 0,
      now: () => step1.rotatedAtMs,
    });
    expect(
      zeroWindow.classify({
        presentedToken: initial.token,
        state: stateAfterStep1,
      }),
    ).toEqual({ status: 'reused_theft', familyId: 'fam-1', generation: 2 });

    // Prove presentedToken (T_g) is cryptographically bound into T_{g+1} derivation.
    const altNext = rotA.deriveNextToken({
      familyId: 'fam-1',
      generation: 2,
      presentedToken: `${initial.token}-different`,
    });
    expect(altNext.token).not.toBe(step1.nextToken);
  });
});

describe('createSocketIOServer periodic readmit', () => {
  test('disconnects revoked sockets on readmit tick, notifies onRevoked, and cleans up timer on close', async () => {
    const activeUsers = new Set(['u1', 'u2']);
    const revokedEvents: Array<{ userId: string; reason: 'revoked' | 'error' }> = [];
    let checkCount = 0;

    const socketHandle = await createSocketIOServer<
      Record<string, (...args: unknown[]) => void>,
      Record<string, (...args: unknown[]) => void>,
      { userId: string },
      { userId: string }
    >({
      transports: ['websocket'],
      handshake: {
        schema: z.object({ userId: z.string() }),
        verify: (parsed) => (activeUsers.has(parsed.userId) ? parsed : null),
      },
      readmit: {
        intervalMs: 35,
        check: (identity) => {
          checkCount += 1;
          if (identity.userId === 'u2' && !activeUsers.has('u2')) {
            throw new Error('session store check threw');
          }
          return activeUsers.has(identity.userId);
        },
        onRevoked: (event) => {
          revokedEvents.push({ userId: event.identity.userId, reason: event.reason });
          if (event.identity.userId === 'u2') {
            throw new Error('onRevoked callback threw');
          }
        },
      },
    });

    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req, srv) {
        return socketHandle.route.handler(req, { params: {}, server: srv });
      },
      websocket: socketHandle.websocket,
    });

    const client1 = createIoClient(`http://127.0.0.1:${server.port}`, {
      transports: ['websocket'],
      auth: { userId: 'u1' },
      reconnection: false,
    });
    const client2 = createIoClient(`http://127.0.0.1:${server.port}`, {
      transports: ['websocket'],
      auth: { userId: 'u2' },
      reconnection: false,
    });

    try {
      await Promise.all([
        new Promise<void>((resolve, reject) => {
          client1.once('connect', () => resolve());
          client1.once('connect_error', reject);
        }),
        new Promise<void>((resolve, reject) => {
          client2.once('connect', () => resolve());
          client2.once('connect_error', reject);
        }),
      ]);
      expect(socketHandle.io.sockets.sockets.size).toBe(2);

      // Revoke u2 (throws in check + throws in onRevoked) while u1 stays connected.
      const c2Disconnected = new Promise<string>((resolve) => {
        client2.once('disconnect', (reason) => resolve(reason));
      });
      activeUsers.delete('u2');
      expect(await c2Disconnected).toBe('io server disconnect');
      expect(client1.connected).toBe(true);

      // Now revoke u1 cleanly.
      const c1Disconnected = new Promise<string>((resolve) => {
        client1.once('disconnect', (reason) => resolve(reason));
      });
      activeUsers.delete('u1');
      expect(await c1Disconnected).toBe('io server disconnect');
      expect(revokedEvents).toEqual([
        { userId: 'u2', reason: 'error' },
        { userId: 'u1', reason: 'revoked' },
      ]);
    } finally {
      client1.close();
      client2.close();
      socketHandle.beginShutdown();
      await socketHandle.close();
      server.stop(true);
    }

    // Prove readmit timer is stopped after beginShutdown()/close() (checkCount stops growing).
    const countAtClose = checkCount;
    await Bun.sleep(100);
    expect(checkCount).toBe(countAtClose);
  });
});
