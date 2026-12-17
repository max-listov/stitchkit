/**
 * A browser entry `env-bundle.test.ts` builds with a real bundler and the
 * `define` of `loadEnvForBundler`, then imports to read what the browser loads.
 */
import { z } from 'zod';
import { defineEnv } from '../../src/entrypoints/env';

export const bundledSite = defineEnv(
  {
    NODE_ENV: z.enum(['development', 'production']).default('development'),
    STKT_PUBLIC_API: z.url(),
    STKT_SECRET: z.string(),
  },
  { clientPrefix: 'STKT_PUBLIC_', shared: ['NODE_ENV'] },
);

/** How the bundler wrote the values in: `object` (Vite, esbuild, Bun) or `string` (Next.js). */
export function bundledForm(): string {
  return typeof process.env.STITCHKIT_BROWSER_ENV;
}

/** The browser's load, as plain data. */
export function browserValues(): unknown {
  return JSON.parse(JSON.stringify(bundledSite.load({ isServer: false })));
}
