/**
 * Browser values a bundler writes into the bundle as one entry.
 *
 * A bundler replaces only an expression written out in the code, so a
 * definition's browser variables would each have to be spelled out by every
 * application. Instead the bundler's config defines one expression — the one
 * this module reads — as the browser values, serialised: Next.js
 * `compiler.define` writes the text in as a string, Vite, esbuild and
 * `Bun.build` write it in as the object it spells. Both forms are read.
 */
import { isRecord } from '../internal/typed';

/** The expression a bundler's `define` replaces with the browser values. */
export const BUNDLED_EXPRESSION = 'process.env.STITCHKIT_BROWSER_ENV';

/**
 * The browser values the bundler wrote in, or `undefined` where nothing was:
 * a server started without a bundler, a test. The expression is written out
 * as the bundler matches it; where no bundler replaced it and the runtime
 * has no `process`, reading it throws and means "not bundled".
 */
export function bundledValues(): Readonly<Record<string, unknown>> | undefined {
  let written: unknown;
  try {
    written = process.env.STITCHKIT_BROWSER_ENV;
  } catch {
    return undefined;
  }
  if (written === undefined || written === '') return undefined;
  const values: unknown = typeof written === 'string' ? parseBundled(written) : written;
  if (!isRecord(values)) {
    throw new TypeError(
      `${BUNDLED_EXPRESSION} must hold the browser values loadEnvForBundler defines`,
    );
  }
  return values;
}

function parseBundled(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new TypeError(
      `${BUNDLED_EXPRESSION} is not the JSON loadEnvForBundler defines`,
      {
        cause: error,
      },
    );
  }
}

/** The `define` entry that writes `values` into the bundle. */
export function bundleDefine(
  values: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  return Object.freeze({ [BUNDLED_EXPRESSION]: JSON.stringify(values) });
}
