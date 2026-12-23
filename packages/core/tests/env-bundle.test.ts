import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { defineEnv, EnvError, type EnvIssue } from '../src/entrypoints/env';
import { loadEnvForBundler, readEnvFile } from '../src/entrypoints/env/file';
import { bundledSite } from './fixtures/env-bundle-entry';
import { BUNDLED_VARIABLE, withBundledEnv, withProcessEnv } from './support/env-bundle';
import { loadOnDemand } from './support/load-on-demand';

/** The one expression a bundler's `define` replaces. */
const BUNDLED_EXPRESSION = 'process.env.STITCHKIT_BROWSER_ENV';
const ENTRY = `${import.meta.dir}/fixtures/env-bundle-entry.ts`;

const dir = mkdtempSync(join(tmpdir(), 'stitchkit-env-bundle-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function envFile(name: string, text: string): string {
  const path = join(dir, name);
  writeFileSync(path, text);
  return path;
}

function issues(run: () => unknown): Pick<EnvIssue, 'reason' | 'message'>[] {
  try {
    run();
  } catch (error) {
    if (!(error instanceof EnvError)) throw error;
    return error.issues.map((issue) => ({
      reason: issue.reason,
      message: issue.message,
    }));
  }
  return [];
}

/** The browser values a `define` holds, parsed. */
function definedValues(define: Readonly<Record<string, string>>): unknown {
  const text = define[BUNDLED_EXPRESSION];
  if (text === undefined) throw new Error(`the define has no ${BUNDLED_EXPRESSION}`);
  return JSON.parse(text);
}

const web = defineEnv(
  {
    STKT_PUBLIC_API: z.url(),
    STKT_SECRET: z.string(),
    STKT_PORT: z.coerce.number().optional(),
  },
  { clientPrefix: 'STKT_PUBLIC_' },
);

/** Every name these tests read or write, unset for a run and restored after it. */
const clean = {
  [BUNDLED_VARIABLE]: undefined,
  STKT_PUBLIC_API: undefined,
  STKT_SECRET: undefined,
  STKT_PORT: undefined,
  STKT_UNDECLARED: undefined,
};

const rootFile = envFile(
  'bundler.env',
  'STKT_PUBLIC_API=https://file.example\nSTKT_SECRET=file-secret\nSTKT_UNDECLARED=leak\n',
);

describe('loadEnvForBundler', () => {
  test('the define holds exactly the browser variables: prefixed and shared, never server or fromPage ones', () => {
    const site = defineEnv(
      {
        NODE_ENV: z.string(),
        STKT_PUBLIC_API: z.url(),
        STKT_PUBLIC_RELEASE: z.string().optional(),
        STKT_PUBLIC_UNSET: z.string().optional(),
        STKT_SITE_KEY: z.string(),
        STKT_SECRET: z.string(),
      },
      { clientPrefix: 'STKT_PUBLIC_', shared: ['NODE_ENV'], fromPage: ['STKT_SITE_KEY'] },
    );
    const environment = {
      NODE_ENV: 'production',
      STKT_PUBLIC_API: 'https://api.example',
      STKT_PUBLIC_RELEASE: '1.4.0',
      STKT_SITE_KEY: 'page-site-key',
      STKT_SECRET: 'server-secret',
      STKT_UNDECLARED: 'undeclared-value',
    };
    const { env, define } = withProcessEnv(clean, () =>
      loadEnvForBundler(site, { environment }),
    );
    expect(Object.keys(define)).toEqual([BUNDLED_EXPRESSION]);
    expect(definedValues(define)).toEqual({
      NODE_ENV: 'production',
      STKT_PUBLIC_API: 'https://api.example',
      STKT_PUBLIC_RELEASE: '1.4.0',
    });
    for (const hidden of ['page-site-key', 'server-secret', 'undeclared-value']) {
      expect(define[BUNDLED_EXPRESSION]).not.toContain(hidden);
    }
    // The config's own values are every declared one, checked as a server reads them.
    expect(env.STKT_SITE_KEY).toBe('page-site-key');
    expect(env.STKT_SECRET).toBe('server-secret');
    expect(Object.isFrozen(define)).toBe(true);
  });

  test('loadEnvForBundler writes the declared values the file supplies into process.env, never undeclared ones', () => {
    withProcessEnv(clean, () => {
      const { env } = loadEnvForBundler(web, {
        file: readEnvFile(rootFile, { required: true }),
      });
      expect(env.STKT_SECRET).toBe('file-secret');
      expect(process.env.STKT_PUBLIC_API).toBe('https://file.example');
      expect(process.env.STKT_SECRET).toBe('file-secret');
      expect(process.env.STKT_UNDECLARED).toBeUndefined();
      expect(Object.hasOwn(process.env, 'STKT_PORT')).toBe(false);
    });
    expect(process.env.STKT_SECRET).toBeUndefined();
  });

  test('loadEnvForBundler writes by the file precedence: the process value is kept, or the file replaces it', () => {
    withProcessEnv({ ...clean, STKT_SECRET: 'process-secret' }, () => {
      const kept = loadEnvForBundler(web, { file: readEnvFile(rootFile) });
      expect(kept.env.STKT_SECRET).toBe('process-secret');
      expect(process.env.STKT_SECRET).toBe('process-secret');
      expect(process.env.STKT_PUBLIC_API).toBe('https://file.example');

      const replaced = loadEnvForBundler(web, {
        file: readEnvFile(rootFile, { precedence: 'file' }),
      });
      expect(replaced.env.STKT_SECRET).toBe('file-secret');
      expect(process.env.STKT_SECRET).toBe('file-secret');
    });
  });

  test('loadEnvForBundler takes a value the config computes over the file and the process, writes and bundles it', () => {
    withProcessEnv({ ...clean, STKT_PUBLIC_API: 'https://process.example' }, () => {
      const { env, define } = loadEnvForBundler(web, {
        file: readEnvFile(rootFile, { precedence: 'file' }),
        values: { STKT_PUBLIC_API: 'https://computed.example' },
      });
      expect(env.STKT_PUBLIC_API).toBe('https://computed.example');
      expect(env.STKT_SECRET).toBe('file-secret');
      expect(definedValues(define)).toEqual({
        STKT_PUBLIC_API: 'https://computed.example',
      });
      expect(process.env.STKT_PUBLIC_API).toBe('https://computed.example');
      expect(process.env.STKT_SECRET).toBe('file-secret');
    });
    withProcessEnv(clean, () => {
      expect(() =>
        loadEnvForBundler(web, {
          file: readEnvFile(rootFile),
          values: { STKT_PORT: 'not-a-port' },
        }),
      ).toThrow(EnvError);
      expect(process.env.STKT_PORT).toBeUndefined();
    });
  });

  test('loadEnvForBundler with environment reads it and writes nothing into process.env', () => {
    withProcessEnv(clean, () => {
      const before = { ...process.env };
      const { env, define } = loadEnvForBundler(web, {
        file: readEnvFile(rootFile),
        environment: {
          STKT_PUBLIC_API: 'https://given.example',
          STKT_SECRET: 'given-secret',
        },
      });
      expect(env.STKT_PUBLIC_API).toBe('https://given.example');
      expect(env.STKT_SECRET).toBe('given-secret');
      expect(definedValues(define)).toEqual({ STKT_PUBLIC_API: 'https://given.example' });
      expect({ ...process.env }).toEqual(before);
    });
  });

  test('loadEnvForBundler refuses an invalid environment before it writes anything', () => {
    const invalid = envFile(
      'bundler-invalid.env',
      'STKT_PUBLIC_API=not-an-address\nSTKT_SECRET=file-secret\n',
    );
    withProcessEnv(clean, () => {
      const before = { ...process.env };
      expect(
        issues(() => loadEnvForBundler(web, { file: readEnvFile(invalid) })).map(
          (issue) => issue.reason,
        ),
      ).toEqual(['invalid']);
      expect({ ...process.env }).toEqual(before);
    });
  });
});

describe('the bundled values', () => {
  test('a bundler writes the define in as an object (Vite, esbuild, Bun) or a string (Next.js), and the browser reads both', async () => {
    const environment = {
      NODE_ENV: 'production',
      STKT_PUBLIC_API: 'https://bundled.example',
      STKT_SECRET: 'server-secret',
    };
    const { define } = withProcessEnv(clean, () =>
      loadEnvForBundler(bundledSite, { environment }),
    );
    const json = define[BUNDLED_EXPRESSION];
    if (json === undefined) throw new Error('no define');
    // Nothing in the process could supply the values: only the bundle holds them.
    expect(process.env[BUNDLED_VARIABLE]).toBeUndefined();
    expect(process.env.STKT_PUBLIC_API).toBeUndefined();
    // Vite and Bun pass the define as it is; Next.js `compiler.define` writes the text as a string.
    const forms = { object: json, string: JSON.stringify(json) };
    for (const [form, written] of Object.entries(forms)) {
      const built = await Bun.build({
        entrypoints: [ENTRY],
        target: 'browser',
        define: { [BUNDLED_EXPRESSION]: written },
        outdir: join(dir, form),
      });
      const [output] = built.outputs;
      if (!built.success || output === undefined)
        throw new Error(`the ${form} build failed`);
      expect(await output.text()).not.toContain('server-secret');
      const bundle: Record<string, unknown> = await loadOnDemand(
        () => import(output.path),
      );
      const { bundledForm, browserValues } = bundle;
      if (typeof bundledForm !== 'function' || typeof browserValues !== 'function') {
        throw new Error('the bundle does not export the entry');
      }
      expect(bundledForm()).toBe(form);
      expect(browserValues()).toEqual({
        NODE_ENV: 'production',
        STKT_PUBLIC_API: 'https://bundled.example',
      });
    }
  });

  test('a bundled value that is not the define refuses to load', () => {
    withProcessEnv({ [BUNDLED_VARIABLE]: '{not json' }, () => {
      expect(() => web.load({ isServer: false })).toThrow(
        /not the JSON loadEnvForBundler/,
      );
    });
    withProcessEnv({ [BUNDLED_VARIABLE]: '"a string"' }, () => {
      expect(() => web.load({ isServer: false })).toThrow(/must hold the browser values/);
    });
  });

  test('in the browser with nothing bundled a missing browser variable says no bundler wrote it in', () => {
    withProcessEnv(clean, () => {
      const unbundled = issues(() => web.load({ isServer: false }));
      expect(unbundled.map((issue) => issue.reason)).toEqual(['missing']);
      expect(unbundled[0]?.message).toContain('no bundler wrote the browser values in');
      expect(unbundled[0]?.message).toContain('loadEnvForBundler().define');
      // The control: values were bundled and this one is not among them — plainly not set.
      const bundledWithout = issues(() =>
        withBundledEnv({}, () => web.load({ isServer: false })),
      );
      expect(bundledWithout).toEqual([{ reason: 'missing', message: 'is not set' }]);
    });
    // Nothing bundled, the runtime's own variable is read by name, as in a test with a document.
    withProcessEnv({ ...clean, STKT_PUBLIC_API: 'https://process.example' }, () => {
      expect(web.load({ isServer: false }).STKT_PUBLIC_API).toBe(
        'https://process.example',
      );
    });
  });

  test('on the server the bundled value wins for a browser variable and is ignored for a server one', () => {
    const environment = {
      STKT_PUBLIC_API: 'https://stale.example',
      STKT_SECRET: 'server-secret',
    };
    withProcessEnv(clean, () => {
      expect(web.load({ isServer: true, environment }).STKT_PUBLIC_API).toBe(
        'https://stale.example',
      );
      const env = withBundledEnv(
        { STKT_PUBLIC_API: 'https://bundled.example', STKT_SECRET: 'bundled-secret' },
        () => web.load({ isServer: true, environment }),
      );
      expect(env.STKT_PUBLIC_API).toBe('https://bundled.example');
      expect(env.STKT_SECRET).toBe('server-secret');
    });
  });
});
