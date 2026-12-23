import { afterEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { defineEnv, EnvError, secret } from '../src/entrypoints/env';
import { withBundledEnv } from './support/env-bundle';

const PAGE_GLOBAL = '__stitchkitEnv';

const site = defineEnv(
  {
    NODE_ENV: z.enum(['development', 'production']).default('development'),
    NEXT_PUBLIC_RELEASE: z.string(),
    API_URL: z.url(),
    RECAPTCHA_SITE_KEY: z.string().min(1),
    DATABASE_URL: secret(z.url()),
  },
  {
    clientPrefix: 'NEXT_PUBLIC_',
    shared: ['NODE_ENV'],
    fromPage: ['API_URL', 'RECAPTCHA_SITE_KEY'],
  },
);

/** Where the page is served: the values of the place, not of the build. */
const place = {
  API_URL: 'https://api.run.example',
  RECAPTCHA_SITE_KEY: 'run-site-key',
  DATABASE_URL: 'postgres://db.run.example/app',
};

/** What the bundler wrote: `process.env.NEXT_PUBLIC_RELEASE` and the shared `NODE_ENV`. */
const bundled = { NEXT_PUBLIC_RELEASE: '1.4.0', NODE_ENV: 'production' };

/** Run a page script the way a browser runs an inline `<script>`. */
function runOnPage(script: string): void {
  new Function(script)();
}

function issues(run: () => unknown): { reason: string; name: string; message: string }[] {
  try {
    run();
  } catch (error) {
    if (!(error instanceof EnvError)) throw error;
    return error.issues.flatMap((issue) =>
      'name' in issue
        ? [{ reason: issue.reason, name: issue.name, message: issue.message }]
        : [],
    );
  }
  return [];
}

afterEach(() => {
  Reflect.deleteProperty(globalThis, PAGE_GLOBAL);
});

describe('env fromPage', () => {
  test('a fromPage variable reaches the browser through the page script, not the bundle', () => {
    runOnPage(site.pageScript({ environment: place }));
    const env = withBundledEnv(bundled, () => site.load({ isServer: false }));
    expect(env.API_URL).toBe('https://api.run.example');
    expect(env.RECAPTCHA_SITE_KEY).toBe('run-site-key');
    expect(env.NEXT_PUBLIC_RELEASE).toBe('1.4.0');
    expect(() => env.DATABASE_URL).toThrow(EnvError);

    // Without the page script the browser has nothing to read, and says why.
    Reflect.deleteProperty(globalThis, PAGE_GLOBAL);
    const refused = issues(() =>
      withBundledEnv(bundled, () => site.load({ isServer: false })),
    );
    expect(refused.map((issue) => issue.name).sort()).toEqual([
      'API_URL',
      'RECAPTCHA_SITE_KEY',
    ]);
    expect(refused.every((issue) => issue.message.includes('pageScript()'))).toBe(true);
  });

  test('the page script carries the fromPage values only', () => {
    const script = site.pageScript({
      environment: { ...place, NEXT_PUBLIC_RELEASE: '9.9.9' },
    });
    expect(script).toContain('run-site-key');
    expect(script).not.toContain('db.run.example');
    expect(script).not.toContain('9.9.9');
  });

  test('the server reads a fromPage variable from its own environment when it runs', () => {
    const env = withBundledEnv(bundled, () =>
      site.load({ environment: place, isServer: true }),
    );
    expect(env.RECAPTCHA_SITE_KEY).toBe('run-site-key');
    expect(env.API_URL).toBe('https://api.run.example');
  });

  test('the page script cannot end its script element or carry markup', () => {
    const hostile = '</script><script>alert(1)</script><!-- & \u2028 \u2029';
    const script = site.pageScript({
      environment: { ...place, RECAPTCHA_SITE_KEY: hostile },
    });
    for (const unsafe of ['<', '>', '&', '\u2028', '\u2029'])
      expect(script).not.toContain(unsafe);
    runOnPage(script);
    const env = withBundledEnv(bundled, () => site.load({ isServer: false }));
    expect(env.RECAPTCHA_SITE_KEY).toBe(hostile);
  });

  test('pageScript checks the values and refuses each wrong one by name', () => {
    const refused = issues(() =>
      site.pageScript({ environment: { API_URL: 'not an address', DATABASE_URL: 'x' } }),
    );
    expect(refused.map((issue) => `${issue.reason} ${issue.name}`).sort()).toEqual([
      'invalid API_URL',
      'missing RECAPTCHA_SITE_KEY',
    ]);
  });

  test('pageScript reads the file by its precedence', () => {
    const file = {
      values: { RECAPTCHA_SITE_KEY: 'file-key', API_URL: 'https://api.file.example' },
    };
    const kept = site.pageScript({
      environment: place,
      file: { ...file, precedence: 'environment' },
    });
    const replaced = site.pageScript({
      environment: place,
      file: { ...file, precedence: 'file' },
    });
    expect(kept).toContain('run-site-key');
    expect(replaced).toContain('file-key');
  });

  test('pageScript runs only on a server and only for a definition with fromPage variables', () => {
    expect(() =>
      defineEnv({ API_URL: z.url() }).pageScript({ environment: place }),
    ).toThrow(/declares none/);
    Reflect.set(globalThis, 'document', {});
    try {
      expect(() => site.pageScript({ environment: place })).toThrow(/runs on the server/);
    } finally {
      Reflect.deleteProperty(globalThis, 'document');
    }
  });

  test('fromPage refuses a variable a bundle would carry, a secret, and one not declared', () => {
    const shape = {
      NODE_ENV: z.string(),
      NEXT_PUBLIC_KEY: z.string(),
      SITE_KEY: z.string(),
      TOKEN: secret(z.string()),
    };
    expect(() =>
      defineEnv(shape, { clientPrefix: 'NEXT_PUBLIC_', fromPage: ['NEXT_PUBLIC_KEY'] }),
    ).toThrow(/writes it into the bundle/);
    expect(() =>
      defineEnv(shape, { shared: ['NODE_ENV'], fromPage: ['NODE_ENV'] }),
    ).toThrow(/shared/);
    expect(() => defineEnv(shape, { fromPage: ['TOKEN'] })).toThrow(/cannot be secret/);
    // A public key named like a secret stays allowed: only a secret() mark refuses.
    expect(() => defineEnv(shape, { fromPage: ['SITE_KEY'] })).not.toThrow();
    // A name through a wider shape type compiles, and is refused when the definition is made.
    const wide: Readonly<Record<string, z.ZodType>> = shape;
    expect(() => defineEnv(wide, { fromPage: ['MISSING'] })).toThrow(/not declared/);
  });

  test('pick keeps the fromPage variables it keeps, and extend joins them', () => {
    const keyOnly = site.pick(['RECAPTCHA_SITE_KEY', 'NEXT_PUBLIC_RELEASE']);
    const script = keyOnly.pageScript({ environment: place });
    expect(script).toContain('run-site-key');
    expect(script).not.toContain('api.run.example');

    const telegram = defineEnv(
      { BOT_USERNAME: z.string() },
      { fromPage: ['BOT_USERNAME'] },
    );
    const joined = defineEnv({ API_URL: z.url() }, { fromPage: ['API_URL'] }).extend(
      telegram,
    );
    runOnPage(joined.pageScript({ environment: { ...place, BOT_USERNAME: 'run_bot' } }));
    expect(joined.load({ isServer: false })).toEqual({
      API_URL: 'https://api.run.example',
      BOT_USERNAME: 'run_bot',
    });
  });

  test('two page scripts on one page add up', () => {
    const api = defineEnv({ API_URL: z.url() }, { fromPage: ['API_URL'] });
    const bot = defineEnv({ BOT_USERNAME: z.string() }, { fromPage: ['BOT_USERNAME'] });
    runOnPage(api.pageScript({ environment: place }));
    runOnPage(bot.pageScript({ environment: { BOT_USERNAME: 'run_bot' } }));
    expect(api.load({ isServer: false }).API_URL).toBe('https://api.run.example');
    expect(bot.load({ isServer: false }).BOT_USERNAME).toBe('run_bot');
  });

  test('skipValidation in the browser returns the page values as they are', () => {
    runOnPage(site.pick(['API_URL']).pageScript({ environment: place }));
    Reflect.set(Reflect.get(globalThis, PAGE_GLOBAL), 'API_URL', 'not an address');
    const env = withBundledEnv(bundled, () =>
      site.load({ isServer: false, skipValidation: true }),
    );
    expect(env.API_URL).toBe('not an address');
    expect(() => env.DATABASE_URL).toThrow(EnvError);
  });

  test('a test overrides a fromPage variable in the browser through the handle', () => {
    runOnPage(site.pageScript({ environment: place }));
    withBundledEnv(bundled, () => {
      const loaded = site.handle({ isServer: false, allowOverride: true });
      const restore = loaded.override({ RECAPTCHA_SITE_KEY: 'test-key' });
      expect(loaded.env.RECAPTCHA_SITE_KEY).toBe('test-key');
      restore();
      expect(loaded.env.RECAPTCHA_SITE_KEY).toBe('run-site-key');
    });
  });
});
