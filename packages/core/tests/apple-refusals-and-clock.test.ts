/** What Apple says when it refuses, and a clock that differs from Apple's. */
import { describe, expect, test } from 'bun:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import {
  AppleEndpointRefusal,
  AppleOidcError,
  createAppleOidcClient,
} from '../src/entrypoints/apple';

const SECRET = 'the-client-secret';
const CODE = 'the-code-of-a-person';

function refusing(answer: () => Response) {
  const client = createAppleOidcClient({
    audiences: ['com.example.app'],
    localJwks: { keys: [] },
    fetch: async () => answer(),
  });
  const failure = async (call: Promise<unknown>) => {
    const error = await call.then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    if (!(error instanceof AppleOidcError)) throw new Error('expected a refusal');
    return error;
  };
  return {
    exchange: () =>
      failure(client.exchangeAuthorizationCode({ code: CODE, clientSecret: SECRET })),
    revoke: () => failure(client.revokeToken({ token: CODE, clientSecret: SECRET })),
  };
}

describe('a refusal of Apple', () => {
  test.each([
    ['invalid_grant', 'INVALID_CREDENTIAL'],
    ['invalid_client', 'MISCONFIGURED'],
    ['unauthorized_client', 'MISCONFIGURED'],
  ] as const)('%s is %s, for an exchange and a revocation', async (error, code) => {
    const { exchange, revoke } = refusing(() =>
      Response.json({ error }, { status: 400 }),
    );
    for (const failure of [await exchange(), await revoke()]) {
      expect(failure.code).toBe(code);
      expect(failure.cause).toBeInstanceOf(AppleEndpointRefusal);
      expect(failure.cause).toMatchObject({ status: 400, error });
    }
  });

  test.each([
    ['a page', () => new Response('<html>', { status: 403 }), 403, 'INVALID_CREDENTIAL'],
    ['no body', () => new Response(null, { status: 400 }), 400, 'INVALID_CREDENTIAL'],
    [
      'another shape',
      () => Response.json([1], { status: 400 }),
      400,
      'INVALID_CREDENTIAL',
    ],
    [
      'a large body',
      () => new Response('x'.repeat(100_000), { status: 400 }),
      400,
      'INVALID_CREDENTIAL',
    ],
    [
      'an outage',
      () => new Response('busy', { status: 503 }),
      503,
      'UPSTREAM_UNAVAILABLE',
    ],
  ] as const)('with %s keeps its status', async (_what, answer, status, code) => {
    const failure = await refusing(answer).exchange();
    expect(failure.code).toBe(code);
    expect(failure.cause).toMatchObject({ status, error: undefined });
  });

  test('carries nothing that was sent, nor what Apple might echo', async () => {
    const failure = await refusing(() =>
      Response.json({ error: `bad ${CODE}`, error_description: SECRET }, { status: 400 }),
    ).exchange();
    const told = `${failure.message} ${String(failure.cause)} ${JSON.stringify(failure.cause)}`;
    expect(told).not.toContain(CODE);
    expect(told).not.toContain(SECRET);
  });
});

describe('a clock that differs', () => {
  async function verify(
    times: { iat: number; exp: number },
    clockToleranceSeconds?: number,
  ): Promise<string> {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const now = Math.floor(Date.now() / 1000);
    const idToken = await new SignJWT({})
      .setProtectedHeader({ alg: 'RS256', kid: 'k' })
      .setIssuer('https://appleid.apple.com')
      .setAudience('com.example.app')
      .setSubject('person')
      .setIssuedAt(now + times.iat)
      .setExpirationTime(now + times.exp)
      .sign(privateKey);
    const client = createAppleOidcClient({
      audiences: ['com.example.app'],
      maxTokenAgeSeconds: 600,
      localJwks: { keys: [{ ...(await exportJWK(publicKey)), kid: 'k', alg: 'RS256' }] },
      ...(clockToleranceSeconds !== undefined && { clockToleranceSeconds }),
    });
    return client.verifyIdToken({ idToken }).then(
      () => 'accepted',
      (error: unknown) => (error instanceof AppleOidcError ? error.code : 'other'),
    );
  }

  test('a token from a few seconds ahead is accepted within the tolerance and refused past it', async () => {
    expect(await verify({ iat: 10, exp: 600 })).toBe('accepted');
    expect(await verify({ iat: 120, exp: 600 })).toBe('INVALID_CREDENTIAL');
    expect(await verify({ iat: 10, exp: 600 }, 0)).toBe('INVALID_CREDENTIAL');
    expect(await verify({ iat: 120, exp: 600 }, 200)).toBe('accepted');
  });

  test('one that has just run out is judged the same way', async () => {
    expect(await verify({ iat: -300, exp: -10 })).toBe('accepted');
    expect(await verify({ iat: -300, exp: -120 })).toBe('INVALID_CREDENTIAL');
  });

  test('a tolerance that would keep old tokens alive is refused', () => {
    for (const clockToleranceSeconds of [-1, 1.5, 301])
      expect(() =>
        createAppleOidcClient({ audiences: ['com.example.app'], clockToleranceSeconds }),
      ).toThrow(AppleOidcError);
  });
});
