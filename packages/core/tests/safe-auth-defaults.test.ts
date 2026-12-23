/**
 * Safe defaults at three trust boundaries: a static directory does not serve
 * hidden files, a JWT without `exp` is not a forever-valid credential, and a
 * Telegram `initData` signature expires without the caller remembering to say so.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, signJwt, staticRoute, verifyJwt } from '../src/entrypoints/server';
import { verifyTelegramInitData } from '../src/entrypoints/telegram';

describe('staticRoute does not serve hidden files', () => {
  let base = '';
  let server: ReturnType<typeof createServer>;
  let origin = '';

  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), 'sk-static-dotfiles-'));
    await mkdir(join(base, '.git'), { recursive: true });
    await mkdir(join(base, '.well-known'), { recursive: true });
    await mkdir(join(base, 'assets'), { recursive: true });
    await writeFile(join(base, '.env'), 'SECRET=1');
    await writeFile(join(base, '.git', 'config'), '[remote "origin"]');
    await writeFile(join(base, 'assets', '.npmrc'), '//registry:_authToken=x');
    await writeFile(join(base, '.well-known', 'security.txt'), 'Contact: a@b.c');
    await writeFile(join(base, 'index.html'), '<p>hi</p>');
    server = createServer({
      port: 0,
      rawRoutes: [
        staticRoute('/static', base),
        staticRoute('/site', base, { allowedDotNames: ['.well-known'] }),
      ],
    });
    origin = `http://localhost:${server.port}`;
  });

  afterAll(async () => {
    await server.shutdown({ gracePeriodMs: 0 });
    await rm(base, { recursive: true, force: true });
  });

  test('/.env and /.git/config answer 404; an ordinary file is served', async () => {
    for (const path of ['/static/.env', '/static/.git/config', '/static/assets/.npmrc']) {
      const res = await fetch(`${origin}${path}`);
      expect({ path, status: res.status }).toEqual({ path, status: 404 });
      expect(await res.text()).toBe('Not found');
    }
    // Percent-encoding the dot does not reach the file either.
    expect((await fetch(`${origin}/static/%2Eenv`)).status).toBe(404);
    const ok = await fetch(`${origin}/static/index.html`);
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe('<p>hi</p>');
  });

  test('allowedDotNames serves exactly the names it lists', async () => {
    expect((await fetch(`${origin}/static/.well-known/security.txt`)).status).toBe(404);
    const allowed = await fetch(`${origin}/site/.well-known/security.txt`);
    expect(allowed.status).toBe(200);
    expect(await allowed.text()).toBe('Contact: a@b.c');
    expect((await fetch(`${origin}/site/.env`)).status).toBe(404);
  });

  test('an allowedDotNames entry that is not one dot-segment name is refused at construction', () => {
    for (const name of ['well-known', '.a/b', '..', '']) {
      expect(() => staticRoute('/x', base, { allowedDotNames: [name] })).toThrow(
        'allowedDotNames',
      );
    }
  });
});

describe('verifyJwt requires exp by default', () => {
  const secret = 'test-secret-key-12345';

  test('a token without exp is refused by default', async () => {
    const token = await signJwt({ sub: 'user-1' }, secret);
    await expect(verifyJwt(token, secret)).rejects.toThrow('Token has no expiry');
  });

  test('expiration: optional accepts it, and still enforces a present exp', async () => {
    const token = await signJwt({ sub: 'user-1' }, secret);
    expect((await verifyJwt(token, secret, { expiration: 'optional' })).sub).toBe(
      'user-1',
    );
    const expired = await signJwt({ sub: 'user-1' }, secret, { expiresInSec: -3600 });
    await expect(verifyJwt(expired, secret, { expiration: 'optional' })).rejects.toThrow(
      'Token expired',
    );
  });

  test('a token with exp in the future passes', async () => {
    const token = await signJwt({ sub: 'user-1' }, secret, { expiresInSec: 3600 });
    expect((await verifyJwt(token, secret)).sub).toBe('user-1');
  });

  test('leewaySeconds, issuer and audience each decide a verdict', async () => {
    const justExpired = await signJwt({ sub: 'u' }, secret, { expiresInSec: -30 });
    expect((await verifyJwt(justExpired, secret)).sub).toBe('u'); // default leeway 60 s
    await expect(verifyJwt(justExpired, secret, { leewaySeconds: 0 })).rejects.toThrow(
      'Token expired',
    );
    const token = await signJwt({ sub: 'u' }, secret, {
      expiresInSec: 3600,
      issuer: 'https://issuer.test',
      audience: 'https://api.test',
    });
    await expect(
      verifyJwt(token, secret, { issuer: 'https://other.test' }),
    ).rejects.toThrow('Token issuer mismatch');
    await expect(
      verifyJwt(token, secret, { audience: 'https://other.test' }),
    ).rejects.toThrow('Token audience mismatch');
    const verified = await verifyJwt(token, secret, {
      issuer: 'https://issuer.test',
      audience: 'https://api.test',
    });
    expect(verified.sub).toBe('u');
  });
});

describe('verifyTelegramInitData bounds the signature age by default', () => {
  const BOT_TOKEN = '123456:AAH-test-token-for-signing-only';
  const AUTH_DATE = 1_800_000_000;

  /** Signed from the outside with node:crypto, the way Telegram signs it. */
  function signed(): string {
    const fields = { auth_date: String(AUTH_DATE), query_id: 'AAH-query' };
    const dataCheckString = Object.entries(fields)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => `${key}=${value}`)
      .join('\n');
    const key = createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
    const hash = createHmac('sha256', key).update(dataCheckString).digest('hex');
    return new URLSearchParams({ ...fields, hash }).toString();
  }

  const at = (ageSeconds: number) => () => (AUTH_DATE + ageSeconds) * 1000;

  test('a string older than one day is refused without maxAgeSeconds', async () => {
    const result = await verifyTelegramInitData({
      initData: signed(),
      botToken: BOT_TOKEN,
      now: at(86_401),
    });
    expect(result).toEqual({ valid: false, reason: 'expired', ageSeconds: 86_401 });
  });

  test('a fresh string passes with the default', async () => {
    const result = await verifyTelegramInitData({
      initData: signed(),
      botToken: BOT_TOKEN,
      now: at(86_400),
    });
    expect(result.valid).toBe(true);
  });

  test('an explicit maxAgeSeconds replaces the default both ways', async () => {
    const week = 7 * 86_400;
    const longer = await verifyTelegramInitData({
      initData: signed(),
      botToken: BOT_TOKEN,
      maxAgeSeconds: week,
      now: at(3 * 86_400),
    });
    expect(longer.valid).toBe(true);
    const shorter = await verifyTelegramInitData({
      initData: signed(),
      botToken: BOT_TOKEN,
      maxAgeSeconds: 300,
      now: at(301),
    });
    expect(shorter).toEqual({ valid: false, reason: 'expired', ageSeconds: 301 });
  });
});
