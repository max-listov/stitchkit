import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { defineEnv, EnvError, type EnvIssue, secret } from '../src/entrypoints/env';
import { withBundledEnv } from './support/env-bundle';

function refusal(run: () => unknown): EnvError {
  try {
    run();
  } catch (error) {
    if (error instanceof EnvError) return error;
    throw error;
  }
  throw new Error('expected an EnvError');
}

function reasons(error: EnvError): Array<[string, EnvIssue['reason']]> {
  return error.issues.map((issue) => [
    'name' in issue ? issue.name : issue.file,
    issue.reason,
  ]);
}

const application = defineEnv(
  {
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    DATABASE_URL: z.url(),
    INTERNAL_API_URL: z.url(),
    SESSION_SIGNING_KEY: secret(z.string().min(8)),
    NEXT_PUBLIC_API_URL: z.url(),
    NEXT_PUBLIC_RECAPTCHA_SITE_KEY: z.string().optional(),
  },
  { clientPrefix: 'NEXT_PUBLIC_', shared: ['NODE_ENV'] },
);

const server = {
  DATABASE_URL: 'postgres://db/app',
  INTERNAL_API_URL: 'http://127.0.0.1:4000',
  SESSION_SIGNING_KEY: 'a-long-signing-key',
};

const bundled = {
  NEXT_PUBLIC_API_URL: 'https://api.example.com',
  NEXT_PUBLIC_RECAPTCHA_SITE_KEY: undefined,
  NODE_ENV: 'production',
};

describe('the browser and the server', () => {
  test('in the browser only the browser variables are read and checked', () => {
    const env = withBundledEnv(bundled, () =>
      application.load({ isServer: false, environment: server }),
    );
    expect(env.NEXT_PUBLIC_API_URL).toBe('https://api.example.com');
    expect(env.NODE_ENV).toBe('production');
    expect(JSON.parse(JSON.stringify(env))).toEqual({
      NODE_ENV: 'production',
      NEXT_PUBLIC_API_URL: 'https://api.example.com',
    });
    // A missing server variable is not the browser's problem; a missing browser one is.
    expect(
      reasons(
        refusal(() =>
          withBundledEnv({ ...bundled, NEXT_PUBLIC_API_URL: '' }, () =>
            application.load({ isServer: false }),
          ),
        ),
      ),
    ).toEqual([['NEXT_PUBLIC_API_URL', 'missing']]);
  });

  test('reading a server variable in the browser is refused by name', () => {
    const env = withBundledEnv(bundled, () => application.load({ isServer: false }));
    const error = refusal(() => env.DATABASE_URL);
    expect(reasons(error)).toEqual([['DATABASE_URL', 'server-only']]);
    expect(error.message).toContain('DATABASE_URL: is a server variable');
    // What is not a declared server variable reads as on any object.
    expect(Reflect.get(env, '$$typeof')).toBeUndefined();
    expect(Reflect.get(env, '__esModule')).toBeUndefined();
    expect(Reflect.get(env, 'UNDECLARED')).toBeUndefined();
    expect(Object.isFrozen(env)).toBe(true);
  });

  test('on the server every variable is checked, and the bundled value wins for a browser variable', () => {
    const env = withBundledEnv(bundled, () =>
      application.load({
        isServer: true,
        environment: { ...server, NEXT_PUBLIC_API_URL: 'https://stale.example.com' },
      }),
    );
    expect(env.DATABASE_URL).toBe('postgres://db/app');
    expect(env.NEXT_PUBLIC_API_URL).toBe('https://api.example.com');
    expect(JSON.stringify(env)).not.toContain('a-long-signing-key');
    expect(
      reasons(
        refusal(() =>
          withBundledEnv(bundled, () =>
            application.load({ isServer: true, environment: {} }),
          ),
        ),
      ),
    ).toEqual([
      ['DATABASE_URL', 'missing'],
      ['INTERNAL_API_URL', 'missing'],
      ['SESSION_SIGNING_KEY', 'missing'],
    ]);
  });

  test('without isServer a page — a global document — is the browser', () => {
    const had = Object.hasOwn(globalThis, 'document');
    const previous: unknown = Reflect.get(globalThis, 'document');
    Reflect.set(globalThis, 'document', {});
    try {
      const env = withBundledEnv(bundled, () =>
        application.load({ environment: server }),
      );
      expect(() => env.DATABASE_URL).toThrow(EnvError);
    } finally {
      if (had) Reflect.set(globalThis, 'document', previous);
      else Reflect.deleteProperty(globalThis, 'document');
    }
    const env = withBundledEnv(bundled, () => application.load({ environment: server }));
    expect(env.DATABASE_URL).toBe('postgres://db/app');
  });

  test('a shared variable is read on both sides; a browser variable cannot be secret', () => {
    const shared = defineEnv(
      { NODE_ENV: z.string(), API_TOKEN: z.string() },
      { clientPrefix: 'PUBLIC_', shared: ['NODE_ENV'] },
    );
    const inBrowser = withBundledEnv({ NODE_ENV: 'test' }, () =>
      shared.load({ isServer: false }),
    );
    expect(inBrowser.NODE_ENV).toBe('test');
    expect(() => inBrowser.API_TOKEN).toThrow(EnvError);
    expect(() =>
      defineEnv({ PUBLIC_KEY: secret(z.string()) }, { clientPrefix: 'PUBLIC_' }),
    ).toThrow(/cannot be secret/);
    expect(() =>
      defineEnv(
        { PUBLIC_URL: z.string() },
        { clientPrefix: 'PUBLIC_', shared: ['PUBLIC_URL'] },
      ),
    ).toThrow(/browser variable already/);
    expect(() => defineEnv({ A: z.string() }, { clientPrefix: '' })).toThrow(TypeError);
    expect(() =>
      defineEnv({ A: z.string() }, { clientPrefix: 'PUBLIC_' }).extend({
        PUBLIC_SECRET: secret(z.string()),
      }),
    ).toThrow(/cannot be secret/);
  });

  test('a rule reaches the browser only when every variable it reads is there', () => {
    const ruled = defineEnv(
      {
        PUBLIC_MAP_STYLE: z.string().optional(),
        PUBLIC_MAP_TOKEN: z.string().optional(),
        MAP_SERVER_KEY: z.string().optional(),
      },
      { clientPrefix: 'PUBLIC_' },
    )
      .requireTogether(['PUBLIC_MAP_STYLE', 'PUBLIC_MAP_TOKEN'])
      .requireWhen('PUBLIC_MAP_STYLE', ['MAP_SERVER_KEY']);
    const browserValues = { PUBLIC_MAP_STYLE: 'dark', PUBLIC_MAP_TOKEN: undefined };
    const loadIn = (isServer: boolean) => () =>
      withBundledEnv(browserValues, () => ruled.load({ isServer, environment: {} }));
    expect(reasons(refusal(loadIn(false)))).toEqual([
      ['PUBLIC_MAP_TOKEN', 'required-together'],
    ]);
    expect(reasons(refusal(loadIn(true)))).toEqual([
      ['PUBLIC_MAP_TOKEN', 'required-together'],
      ['MAP_SERVER_KEY', 'required-when'],
    ]);
  });
});

describe('skipValidation', () => {
  test('skipValidation returns the raw values unchecked, with secrets hidden and server variables still refused in the browser', () => {
    const onServer = withBundledEnv(
      { ...bundled, NEXT_PUBLIC_API_URL: 'not a url' },
      () =>
        application.load({
          environment: { SESSION_SIGNING_KEY: 'short' },
          isServer: true,
          skipValidation: true,
        }),
    );
    expect(Reflect.get(onServer, 'NEXT_PUBLIC_API_URL')).toBe('not a url');
    expect(Reflect.get(onServer, 'DATABASE_URL')).toBeUndefined();
    expect(Reflect.get(onServer, 'NODE_ENV')).toBe('production');
    expect(JSON.stringify(onServer)).not.toContain('short');
    const inBrowser = withBundledEnv(bundled, () =>
      application.load({ isServer: false, skipValidation: true }),
    );
    expect(() => inBrowser.SESSION_SIGNING_KEY).toThrow(EnvError);
  });
});

describe('check and extend', () => {
  const pool = defineEnv({
    POOL_MIN: z.coerce.number().int().default(1),
    POOL_MAX: z.coerce.number().int().default(10),
    LABEL: z.string().optional(),
  }).check(
    ['POOL_MIN', 'POOL_MAX'],
    (values) => values.POOL_MIN <= values.POOL_MAX,
    'must not exceed POOL_MAX',
  );

  test('check refuses a relation between parsed values, and waits for each to be valid', () => {
    expect(pool.parse({ POOL_MIN: '2', POOL_MAX: '4' })).toEqual({
      POOL_MIN: 2,
      POOL_MAX: 4,
    });
    const error = refusal(() => pool.parse({ POOL_MIN: '8', POOL_MAX: '4' }));
    expect(reasons(error)).toEqual([['POOL_MIN', 'check']]);
    expect(error.message).toContain('POOL_MIN: must not exceed POOL_MAX');
    expect(reasons(refusal(() => pool.parse({ POOL_MIN: 'x', POOL_MAX: '4' })))).toEqual([
      ['POOL_MIN', 'invalid'],
    ]);
    expect(pool.pick(['POOL_MIN', 'LABEL']).parse({ POOL_MIN: '99' })).toEqual({
      POOL_MIN: 99,
    });
    expect(() => pool.check(['POOL_MIN'], () => true, ' ')).toThrow(TypeError);
  });

  test('extend takes a definition with its rules and shared variables', () => {
    const web = defineEnv(
      { NODE_ENV: z.string().default('development'), PUBLIC_SITE: z.url() },
      { clientPrefix: 'PUBLIC_', shared: ['NODE_ENV'] },
    );
    const joined = web.extend(pool);
    expect(
      reasons(
        refusal(() =>
          joined.parse({
            PUBLIC_SITE: 'https://a.example',
            POOL_MIN: '9',
            POOL_MAX: '1',
          }),
        ),
      ),
    ).toEqual([['POOL_MIN', 'check']]);
    const inBrowser = withBundledEnv(
      { NODE_ENV: 'test', PUBLIC_SITE: 'https://a.example' },
      () => joined.load({ isServer: false }),
    );
    expect(inBrowser.NODE_ENV).toBe('test');
    expect(() => inBrowser.POOL_MAX).toThrow(EnvError);
    const other = defineEnv({ VITE_X: z.string() }, { clientPrefix: 'VITE_' });
    // @ts-expect-error the prefixes differ
    expect(() => web.extend(other)).toThrow(/clientPrefix/);
  });
});

describe('one module for both sides', () => {
  test('stitchkit/env bundles for a browser without a Node built-in; reading a file stays on the server', async () => {
    const bundle = (entry: string) =>
      Bun.build({
        entrypoints: [new URL(entry, import.meta.url).pathname],
        target: 'browser',
        external: ['zod'],
        throw: false,
      });
    const env = await bundle('../src/entrypoints/env.ts');
    expect(env.success).toBe(true);
    const [output] = env.outputs;
    expect(await output?.text()).not.toMatch(/\bnode:/);
    // The control: the server entry reaches the file system, which a browser bundle cannot.
    expect((await bundle('../src/entrypoints/env/file.ts')).success).toBe(false);
  });
});
