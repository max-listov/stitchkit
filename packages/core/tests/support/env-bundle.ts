/**
 * The process environment a `stitchkit/env` test runs under, restored exactly.
 *
 * `load` reads the browser values a bundler wrote in from
 * `process.env.STITCHKIT_BROWSER_ENV` — in a test, where no bundler replaced
 * the expression, the runtime's own variable. A test sets it, or any other
 * variable, for the duration of a synchronous run and gets back the variables
 * as they were: an unset one deleted, a set one written back.
 */

/** The variable the bundled browser values are read from where no bundler replaced it. */
export const BUNDLED_VARIABLE = 'STITCHKIT_BROWSER_ENV';

/**
 * Run `run` with `values` in `process.env` — `undefined` unsets a name — and
 * restore every touched name afterwards, whether `run` returns or throws.
 */
export function withProcessEnv<T>(
  values: Readonly<Record<string, string | undefined>>,
  run: () => T,
): T {
  const previous = new Map<string, string | undefined>();
  for (const [name, value] of Object.entries(values)) {
    previous.set(name, Object.hasOwn(process.env, name) ? process.env[name] : undefined);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    const result = run();
    if (result instanceof Promise)
      throw new TypeError('withProcessEnv runs synchronous code only');
    return result;
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/**
 * Run `run` as a bundle the bundler wrote `values` into: the browser values,
 * serialised as `loadEnvForBundler`'s `define` holds them. A name given
 * `undefined` is left out, as `JSON.stringify` leaves it out.
 */
export function withBundledEnv<T>(
  values: Readonly<Record<string, string | undefined>>,
  run: () => T,
): T {
  return withProcessEnv({ [BUNDLED_VARIABLE]: JSON.stringify(values) }, run);
}
