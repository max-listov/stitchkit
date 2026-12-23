import { describe, expect, test } from 'bun:test';
import { createTrustFenceFromEnv } from 'stitchkit/server';

function proxied(origin: string): Request {
  return new Request('http://127.0.0.1:3211/api/board', {
    method: 'POST',
    headers: { host: '127.0.0.1:3211', origin },
  });
}

describe('a fenced API role behind the web role', () => {
  const fence = createTrustFenceFromEnv(
    {
      TRUSTED_HOSTS: '127.0.0.1:3211',
      CORS_ORIGIN: 'https://tools.example',
      PUBLIC_WEB_ORIGIN: 'https://app.example',
      PUBLIC_WEB_HOSTS: 'app.example, www.app.example:8443',
    },
    { onRefused: () => undefined },
  );

  test.each([
    'https://app.example',
    'https://www.app.example:8443',
    'https://tools.example',
  ])('admits a browser on %s, which the deployment claims', (origin) => {
    expect(fence?.check(proxied(origin), 'http')).toBeUndefined();
  });

  test('refuses a page anywhere else', () => {
    expect(fence?.check(proxied('https://evil.example'), 'http')?.reason).toBe(
      'origin-mismatch',
    );
  });

  test('a checkout without TRUSTED_HOSTS has no fence', () => {
    expect(createTrustFenceFromEnv({ PUBLIC_WEB_HOSTS: 'app.example' })).toBeUndefined();
  });
});
