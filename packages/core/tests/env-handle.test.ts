import { describe, expect, test } from 'bun:test';
import { inspect } from 'node:util';
import { z } from 'zod';
import { defineEnv, EnvError, secret } from '../src/entrypoints/env';
import { withBundledEnv } from './support/env-bundle';

const app = defineEnv({
  DATABASE_URL: z.url(),
  MEDIA_STORE: z.enum(['disk', 's3']).default('disk'),
  MEDIA_S3_BUCKET: z.string().optional(),
  BOT_TOKEN: secret(z.string()).optional(),
}).requireWhen({ MEDIA_STORE: 's3' }, ['MEDIA_S3_BUCKET']);

const environment = { DATABASE_URL: 'postgres://db/app', BOT_TOKEN: 'live-token' };

function issueReasons(run: () => unknown): string[] {
  try {
    run();
  } catch (error) {
    if (error instanceof EnvError) return error.issues.map((issue) => issue.reason);
    throw error;
  }
  return [];
}

describe('env handle', () => {
  test('override replaces the values every reader sees, and restore gives them back', () => {
    const loaded = app.handle({ environment, allowOverride: true });
    const { env } = loaded;
    const readBot = () => env.BOT_TOKEN;
    expect(readBot()).toBe('live-token');

    const restore = loaded.override({ BOT_TOKEN: 'fixture-token' });
    expect(readBot()).toBe('fixture-token');
    expect(loaded.env).toBe(env);

    restore();
    expect(readBot()).toBe('live-token');
  });

  test('override is refused unless the handle allows it', () => {
    const fixed = app.handle({ environment });
    expect(() => fixed.override({ BOT_TOKEN: 'x' })).toThrow(/allowOverride/);
    expect(fixed.env.BOT_TOKEN).toBe('live-token');
    const off = app.handle({ environment, allowOverride: false });
    expect(() => off.override({ BOT_TOKEN: 'x' })).toThrow(TypeError);
    expect(() =>
      app.handle({ environment, allowOverride: true }).override({}),
    ).not.toThrow();
  });

  test('override wins over the file whatever its precedence, and undefined or empty unsets', () => {
    for (const precedence of ['file', 'environment'] as const) {
      const loaded = app.handle({
        environment: { DATABASE_URL: 'postgres://db/app' },
        file: { values: { BOT_TOKEN: 'developer-token' }, precedence },
        allowOverride: true,
      });
      expect(loaded.env.BOT_TOKEN).toBe('developer-token');
      const replace = loaded.override({ BOT_TOKEN: 'fixture' });
      expect(loaded.env.BOT_TOKEN).toBe('fixture');
      replace();
      const unset = loaded.override({ BOT_TOKEN: undefined });
      expect(loaded.env.BOT_TOKEN).toBeUndefined();
      unset();
      loaded.override({ BOT_TOKEN: '' });
      expect(loaded.env.BOT_TOKEN).toBeUndefined();
    }
  });

  test('a refused override throws and leaves the values as they were', () => {
    const loaded = app.handle({ environment, allowOverride: true });
    expect(issueReasons(() => loaded.override({ MEDIA_STORE: 's3' }))).toEqual([
      'required-when',
    ]);
    expect(loaded.env.MEDIA_STORE).toBe('disk');
    expect(issueReasons(() => loaded.override({ DATABASE_URL: 'not a url' }))).toEqual([
      'invalid',
    ]);
    expect(loaded.env.DATABASE_URL).toBe('postgres://db/app');
    loaded.override({ MEDIA_STORE: 's3', MEDIA_S3_BUCKET: 'media' });
    expect(loaded.env.MEDIA_STORE).toBe('s3');
    expect(loaded.env.MEDIA_S3_BUCKET).toBe('media');
  });

  test('override refuses a name the definition does not declare when a wider type lets it through', () => {
    const loaded = app.handle({ environment, allowOverride: true });
    const values: Readonly<Record<string, string>> = { BOT_TOKNE: 'typo' };
    expect(() => loaded.override(values)).toThrow(/BOT_TOKNE/);
  });

  test('overrides add up and restore in reverse order', () => {
    const loaded = app.handle({ environment, allowOverride: true });
    const outer = loaded.override({ MEDIA_STORE: 's3', MEDIA_S3_BUCKET: 'outer' });
    const inner = loaded.override({ MEDIA_S3_BUCKET: 'inner' });
    expect(loaded.env.MEDIA_STORE).toBe('s3');
    expect(loaded.env.MEDIA_S3_BUCKET).toBe('inner');
    inner();
    expect(loaded.env.MEDIA_S3_BUCKET).toBe('outer');
    outer();
    expect(loaded.env.MEDIA_STORE).toBe('disk');
    expect(loaded.env.MEDIA_S3_BUCKET).toBeUndefined();
  });

  test('the env of a handle cannot be written and shows its secrets masked', () => {
    const loaded = app.handle({ environment, allowOverride: true });
    loaded.override({ BOT_TOKEN: 'fixture-secret' });
    const write = () => Reflect.set(loaded.env, 'BOT_TOKEN', 'other');
    expect(write()).toBe(false);
    expect(Object.isFrozen(loaded.env)).toBe(true);
    expect(JSON.stringify(loaded.env)).not.toContain('fixture-secret');
    expect(inspect(loaded.env)).not.toContain('fixture-secret');
    expect(Bun.inspect(loaded.env)).not.toContain('fixture-secret');
    expect(JSON.parse(JSON.stringify(loaded.env)).DATABASE_URL).toBe('postgres://db/app');
    expect(loaded.env.BOT_TOKEN).toBe('fixture-secret');
  });

  test('handle reads what load reads: file, environment, bundled values, side and skipValidation', () => {
    const site = defineEnv(
      { NEXT_PUBLIC_API: z.url(), API_SECRET: z.string(), PORT: z.coerce.number() },
      { clientPrefix: 'NEXT_PUBLIC_' },
    );
    withBundledEnv({ NEXT_PUBLIC_API: 'https://api.example' }, () => {
      const server = site.handle({
        isServer: true,
        environment: {
          API_SECRET: 'server-secret',
          NEXT_PUBLIC_API: 'https://stale.example',
        },
        file: { values: { PORT: '8080' }, precedence: 'environment' },
      });
      expect(server.env).toEqual(
        site.load({
          isServer: true,
          environment: {
            API_SECRET: 'server-secret',
            NEXT_PUBLIC_API: 'https://stale.example',
          },
          file: { values: { PORT: '8080' }, precedence: 'environment' },
        }),
      );
      expect(server.env.NEXT_PUBLIC_API).toBe('https://api.example');
      expect(server.env.PORT).toBe(8080);

      const browser = site.handle({ isServer: false, allowOverride: true });
      expect(browser.env.NEXT_PUBLIC_API).toBe('https://api.example');
      expect(issueReasons(() => browser.env.API_SECRET)).toEqual(['server-only']);
      expect(Object.keys(browser.env)).toEqual(['NEXT_PUBLIC_API']);
      browser.override({ NEXT_PUBLIC_API: 'https://test.example' });
      expect(browser.env.NEXT_PUBLIC_API).toBe('https://test.example');
    });

    const unchecked = withBundledEnv({ NEXT_PUBLIC_API: 'not checked' }, () =>
      site.handle({ environment: {}, isServer: true, skipValidation: true }),
    );
    expect(unchecked.env.NEXT_PUBLIC_API).toBe('not checked');
    expect(unchecked.env.PORT).toBeUndefined();
  });
});
