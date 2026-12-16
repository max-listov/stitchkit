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
 * The variables a browser holds: those whose name starts with the client
 * prefix `P`, and the shared ones `H`.
 */
export type EnvBrowserNames<S extends EnvShape, P extends string, H extends string> =
  | ([P] extends [never] ? never : Extract<keyof S, `${P}${string}`>)
  | Extract<H, keyof S>;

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
export interface EnvSidesOptions<P extends string, H extends string> {
  /**
   * A variable whose name starts with it is a browser variable (`NEXT_PUBLIC_`,
   * `VITE_`, `PUBLIC_`): the rule a bundler uses to decide what it writes into
   * a browser bundle. Absent: every variable is a server variable.
   */
  readonly clientPrefix?: P;
  /** Variables both sides read without the prefix, such as `NODE_ENV`. */
  readonly shared?: readonly H[];
}

/** An environment file's values and which side wins when it and the environment both set a name. */
export interface EnvLoadFile {
  /** What the file holds: `readEnvFile` from `stitchkit/env/file`, on the server. */
  readonly values: EnvSource;
  /**
   * `'environment'` keeps a value the process already has — what a supervisor
   * or a test supplied; `'file'` lets the file replace it — a long-lived
   * process manager that keeps stale variables. An empty value on either side
   * counts as unset and never hides the other.
   */
  readonly precedence: 'file' | 'environment';
}

/** What `load` takes on either side, the client values aside. */
export interface EnvLoadCommonOptions {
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

/**
 * Where `load` takes the values from. A definition with browser variables
 * needs `client`: each of them written out as `process.env.NAME` (or the
 * bundler's own form, `import.meta.env.NAME`), the only form a bundler
 * replaces with its value.
 */
export type EnvLoadOptions<C extends string = never> = EnvLoadCommonOptions &
  ([C] extends [never]
    ? { readonly client?: undefined }
    : { readonly client: { readonly [K in C]: string | undefined } });

/** A declared environment. Every method returns a new definition; none changes this one. */
export interface EnvDefinition<
  S extends EnvShape,
  P extends string = never,
  H extends string = never,
> {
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
   * On a server: `client`, then the process environment and the file. In a
   * browser: `client` only, and reading a server variable is refused.
   */
  load(
    ...options: [EnvBrowserNames<S, P, H>] extends [never]
      ? [options?: EnvLoadOptions]
      : [options: EnvLoadOptions<EnvBrowserNames<S, P, H>>]
  ): EnvValues<S>;
  /** Names whose values are secret: marked with `secret()` or named as a secret. */
  secretNames(): readonly string[];
}
