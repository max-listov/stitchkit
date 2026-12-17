/**
 * The public types of a declared environment: its shape and loaded values, the
 * split between the browser and the server, what `load` takes, and the
 * definition every method returns.
 */
import type { z } from 'zod';
import type { EnvConditionValue } from './rules';

/** The variables of an environment: each name to the Zod schema of its value. */
export type EnvShape = Readonly<Record<string, z.ZodType>>;

/** The loaded environment: each variable's parsed value, read-only. */
export type EnvValues<S extends EnvShape> = Readonly<
  z.output<z.ZodObject<{ -readonly [K in keyof S]: S[K] }>>
>;

/** Raw values by name, as `process.env` holds them. */
export type EnvSource = Readonly<Record<string, string | undefined>>;

/**
 * When a rule applies: the name of a variable that is set, or exactly one
 * variable and the parsed value it must equal (`{ MEDIA_STORE: 's3' }`).
 */
export type EnvCondition<S extends EnvShape> =
  | (keyof S & string)
  | {
      [K in keyof S & string]: {
        readonly [P in K]: Extract<z.output<S[P]>, EnvConditionValue>;
      } & {
        readonly [P in Exclude<keyof S & string, K>]?: never;
      };
    }[keyof S & string];

/** How `defineEnv` splits the variables between the browser and the server. */
export interface EnvSidesOptions<
  P extends string,
  H extends string,
  F extends string = string,
> {
  /**
   * A variable whose name starts with it is a browser variable (`NEXT_PUBLIC_`,
   * `VITE_`, `PUBLIC_`): the rule a bundler uses to decide what it writes into
   * a browser bundle. Absent: every variable is a server variable.
   */
  readonly clientPrefix?: P;
  /** Variables both sides read without the prefix, such as `NODE_ENV`. */
  readonly shared?: readonly H[];
  /**
   * Variables the browser reads from the page instead of the bundle: values of
   * the place the application runs in (a site key, a public client id, a bot
   * name). The server writes them into the page with `pageScript()` when it
   * serves it, so one build serves every place. Named without the prefix,
   * which would make a bundler write them into the bundle; never `secret()`.
   */
  readonly fromPage?: readonly F[];
}

/** An environment file's values and which side wins when it and the environment both set a name. */
export interface EnvLoadFile {
  /** What the file holds; `readEnvFile` from `stitchkit/env/file` gives the whole object, on the server. */
  readonly values: EnvSource;
  /**
   * `'environment'` keeps a value the process already has — what a supervisor
   * or a test supplied; `'file'` lets the file replace it — a long-lived
   * process manager that keeps stale variables. An empty value on either side
   * counts as unset and never hides the other.
   */
  readonly precedence: 'file' | 'environment';
}

/**
 * What `load` takes. The browser variables need nothing here: the bundler
 * writes them into the bundle from `loadEnvForBundler`'s `define`.
 */
export interface EnvLoadOptions {
  /** An environment file's values beside the process environment; read on the server only. */
  readonly file?: EnvLoadFile;
  /** The values to use in place of `process.env` on the server — a test, an isolated run. */
  readonly environment?: EnvSource;
  /**
   * Whether this runs on a server. Absent: a server is where there is no
   * `document`. In the browser only the browser variables are read and checked.
   */
  readonly isServer?: boolean;
  /**
   * Return the raw values without checking them — a build that imports the
   * module and never runs the application. The values are strings or absent,
   * whatever the schemas say; secrets stay hidden and server variables stay
   * refused in the browser.
   */
  readonly skipValidation?: boolean;
}

/** What `handle` takes: what `load` takes, and whether a test may override the values. */
export interface EnvHandleOptions extends EnvLoadOptions {
  /**
   * Whether `override` may replace the values: `true` for a test run. Absent
   * or `false`, `override` throws, so code outside a test cannot change the
   * environment it was started with.
   */
  readonly allowOverride?: boolean;
}

/**
 * A loaded environment a test can override. The application exports `env`
 * once; a test calls `override` and the restore function it returns.
 */
export interface EnvHandle<S extends EnvShape> {
  /**
   * The current values, read as `load`'s result is read. It cannot be written,
   * and it shows itself with the secrets masked. Every declared variable is
   * an own key, an unset one reading `undefined`.
   */
  readonly env: EnvValues<S>;
  /**
   * Load again with `values` over every other source — the file whatever its
   * precedence, the process environment, the bundled values — and return the
   * function that restores the values from before. A name given `undefined`
   * or `''` is unset. The schemas and rules apply, so a refused override
   * throws {@link EnvError} and changes nothing. Overrides add up; restore
   * them in reverse order. The names are the declared ones: a misspelt name
   * does not compile, and one passed through a wider type is refused when
   * the override runs.
   */
  override(values: { readonly [K in keyof S & string]?: string | undefined }): () => void;
}

/** The client prefix a definition carries in its type, so `extend` refuses another prefix when it compiles. */
declare const clientPrefixOf: unique symbol;

/** A declared environment. Every method returns a new definition; none changes this one. */
export interface EnvDefinition<
  S extends EnvShape,
  P extends string = never,
  H extends string = never,
> {
  /** Type only: never set at run time. */
  readonly [clientPrefixOf]?: P;
  /** Each variable's schema, in declaration order — what `declareEnvVariables` describes. */
  readonly shape: S;
  /** Only the named variables, for one role; a rule moves along only when every variable it reads does. */
  pick<const K extends keyof S & string>(
    names: readonly K[],
  ): EnvDefinition<Pick<S, K>, P, Extract<H, K>>;
  /** Add variables, or replace the schema of declared ones (for example to require one). */
  extend<const M extends EnvShape>(more: M): EnvDefinition<Omit<S, keyof M> & M, P, H>;
  /** Add another definition's variables together with its rules and shared variables. */
  extend<const M extends EnvShape, const H2 extends string>(
    more: EnvDefinition<M, P, H2> | EnvDefinition<M, never, H2>,
  ): EnvDefinition<Omit<S, keyof M> & M, P, H | H2>;
  /** Require all of `names` — two or more — as soon as one of them is set. */
  requireTogether(
    names: readonly [keyof S & string, keyof S & string, ...(keyof S & string)[]],
  ): EnvDefinition<S, P, H>;
  /**
   * Require `names` when the condition holds: a variable is set, or its parsed
   * value — a default included — equals the given one.
   */
  requireWhen(
    condition: EnvCondition<S>,
    names: readonly [keyof S & string, ...(keyof S & string)[]],
  ): EnvDefinition<S, P, H>;
  /**
   * Refuse the environment with `message` unless `passes` holds for the parsed
   * values of `names` — a relation no single schema states, such as a minimum
   * not above its maximum. Checked only when each of `names` is valid itself.
   */
  check<const K extends keyof S & string>(
    names: readonly [K, ...K[]],
    passes: (values: EnvValues<Pick<S, K>>) => boolean,
    message: string,
  ): EnvDefinition<S, P, H>;
  /** Validate raw values on either side; throws {@link EnvError} with every problem. Reads nothing else. */
  parse(environment: EnvSource): EnvValues<S>;
  /**
   * Validate the environment of the side this runs on; never writes `process.env`.
   * On a server: the process environment and the file, the bundled browser
   * values over them when a bundler wrote them in. In a browser: the bundled
   * values and the `fromPage` values the page script left, and reading a
   * server variable is refused.
   */
  load(options?: EnvLoadOptions): EnvValues<S>;
  /**
   * Load as `load` does into an object a test can override — the form for an
   * application whose tests change the environment its modules read.
   */
  handle(options?: EnvHandleOptions): EnvHandle<S>;
  /** Names whose values are secret: marked with `secret()` or named as a secret. */
  secretNames(): readonly string[];
  /**
   * The script that brings the `fromPage` variables to the page, read and
   * checked on the server from the same sources `load` reads: the body of an
   * inline `<script>` rendered before the application's own scripts, or of a
   * script file. Render it when the page is served — a page rendered while
   * building carries the build's values. Throws {@link EnvError} when a value
   * is refused, and a `TypeError` in a browser or without `fromPage` variables.
   */
  pageScript(options?: Pick<EnvLoadOptions, 'environment' | 'file'>): string;
}
