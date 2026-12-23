/**
 * An application's environment, declared once as Zod schemas: projected per
 * role, split between the browser and the server, loaded without touching
 * `process.env`, refused with one report of every problem, and described for
 * the project declaration.
 *
 * Nothing here reads a file or imports a Node built-in, so the same module is
 * imported by server code and by a browser bundle. A server reads its file with
 * `readEnvFile` from `stitchkit/env/file` and hands `load` the values.
 */
import { z } from 'zod';
import { ENVIRONMENT_VARIABLE_NAME } from '../internal/environment-variable-name';
import { envValuesAsDeclared, isRecord, pickKeys } from '../internal/typed';
import { bundleDefine, bundledValues } from './bundle';
import { createEnvHandle, withOverride } from './handle';
import { EnvError, type EnvIssue, withoutValue } from './issues';
import { deliveredPageValues, renderPageScript } from './page';
import { checkRules, type EnvRule, ruleNames } from './rules';
import { hideSecrets, isMarkedSecret, isSecretVariable } from './secret';
import {
  browserNames,
  checkSides,
  type EnvSides,
  guardServerVariables,
  joinSides,
  runsOnServer,
  visibleInBrowser,
} from './sides';
import type {
  EnvCondition,
  EnvDefinition,
  EnvHandle,
  EnvHandleOptions,
  EnvLoadOptions,
  EnvShape,
  EnvSidesOptions,
  EnvSource,
  EnvValues,
} from './types';

/**
 * Names a plain object already answers for: the loaded object's own `toJSON`,
 * and everything every object inherits, which a lookup by name would find
 * where no variable was set.
 */
const RESERVED_NAMES = new Set([
  'toJSON',
  ...Object.getOwnPropertyNames(Object.prototype),
]);

const NO_SIDES: EnvSides = { shared: new Set(), fromPage: new Set() };

/** What a refused `fromPage` variable says when no page script ran: the cause, not "is not set". */
const NOT_ON_PAGE =
  'is not on the page: the server renders pageScript() into it before the application';

/** What a refused browser variable says when no bundler wrote the values in: the cause, not "is not set". */
const NOT_BUNDLED =
  'is not set, and no bundler wrote the browser values in: its config takes loadEnvForBundler().define';

/** The sources a load or a bundle reads on the server. */
type ServerSources = Pick<EnvLoadOptions, 'environment' | 'file'>;

function checkShape(shape: EnvShape): void {
  for (const [name, schema] of Object.entries(shape)) {
    if (!ENVIRONMENT_VARIABLE_NAME.test(name) || RESERVED_NAMES.has(name)) {
      throw new TypeError(`"${name}" is not an environment variable name`);
    }
    if (!(schema instanceof z.ZodType)) {
      throw new TypeError(`The schema of ${name} is not a Zod schema`);
    }
  }
}

function checkNames(shape: EnvShape, names: readonly string[], use: string): void {
  if (new Set(names).size !== names.length)
    throw new TypeError(`${use} names a variable twice`);
  for (const name of names) {
    if (!Object.hasOwn(shape, name)) {
      throw new TypeError(`${use} names ${name}, which is not declared`);
    }
  }
}

function conditionRule(condition: unknown, names: readonly string[]): EnvRule {
  if (typeof condition === 'string') return { kind: 'when-set', condition, names };
  const entries =
    typeof condition === 'object' && condition !== null ? Object.entries(condition) : [];
  const [entry] = entries;
  if (entries.length !== 1 || entry === undefined) {
    throw new TypeError(
      'requireWhen takes one variable and its value, for example { MEDIA_STORE: "s3" }',
    );
  }
  const [name, value] = entry;
  if (
    typeof value !== 'string' &&
    typeof value !== 'number' &&
    typeof value !== 'boolean'
  ) {
    throw new TypeError(`requireWhen compares ${name} with a string, number or boolean`);
  }
  return { kind: 'when-equal', condition: name, value, names };
}

/** Each named variable's first non-empty raw value across the layers, in their order. */
function presentValues(
  names: readonly string[],
  layers: readonly Readonly<Record<string, unknown>>[],
): Record<string, string> {
  const raw: Record<string, string> = {};
  for (const name of names) {
    for (const layer of layers) {
      // Only the layer's own entries: a value its prototype supplies was never set.
      const value = Object.hasOwn(layer, name) ? layer[name] : undefined;
      if (typeof value === 'string' && value !== '') {
        raw[name] = value;
        break;
      }
    }
  }
  return raw;
}

/** The process environment where there is one; a runtime without `process` has none. */
function processEnvironment(): Readonly<Record<string, unknown>> {
  const proc: unknown = Reflect.get(globalThis, 'process');
  return isRecord(proc) && isRecord(proc.env) ? proc.env : {};
}

/** The server's sources in the order they win: the file first only when it takes precedence. */
function serverLayers(
  given: ServerSources,
): readonly Readonly<Record<string, unknown>>[] {
  const environment = given.environment ?? processEnvironment();
  const file = given.file;
  if (file === undefined) return [environment];
  return file.precedence === 'file'
    ? [file.values, environment]
    : [environment, file.values];
}

/** Whether `extend` was handed a definition rather than a shape. */
function isDefinition<M extends EnvShape, P extends string, H extends string>(
  value: M | EnvDefinition<M, P, H> | EnvDefinition<M, never, H>,
): value is EnvDefinition<M, P, H> | EnvDefinition<M, never, H> {
  return value instanceof Definition;
}

class Definition<S extends EnvShape, P extends string, H extends string>
  implements EnvDefinition<S, P, H>
{
  readonly shape: S;

  constructor(
    shape: S,
    private readonly rules: readonly EnvRule[],
    private readonly sides: EnvSides,
  ) {
    this.shape = Object.freeze(shape);
  }

  pick<const K extends keyof S & string>(
    names: readonly K[],
  ): EnvDefinition<Pick<S, K>, P, Extract<H, K>> {
    checkNames(this.shape, names, 'pick');
    const kept = new Set<string>(names);
    return new Definition(
      pickKeys(this.shape, names),
      this.rules.filter((rule) => ruleNames(rule).every((name) => kept.has(name))),
      {
        ...this.sides,
        shared: new Set([...this.sides.shared].filter((name) => kept.has(name))),
        fromPage: new Set([...this.sides.fromPage].filter((name) => kept.has(name))),
      },
    );
  }

  extend<const M extends EnvShape>(more: M): EnvDefinition<Omit<S, keyof M> & M, P, H>;
  extend<const M extends EnvShape, const H2 extends string>(
    more: EnvDefinition<M, P, H2> | EnvDefinition<M, never, H2>,
  ): EnvDefinition<Omit<S, keyof M> & M, P, H | H2>;
  extend<const M extends EnvShape, const H2 extends string>(
    more: M | EnvDefinition<M, P, H2> | EnvDefinition<M, never, H2>,
  ): EnvDefinition<Omit<S, keyof M> & M, P, H | H2> {
    const added: M = isDefinition(more) ? more.shape : more;
    const other = more instanceof Definition ? more : undefined;
    checkShape(added);
    for (const [name, schema] of Object.entries(added)) {
      const declared = this.shape[name];
      if (declared !== undefined && isMarkedSecret(declared) && !isMarkedSecret(schema)) {
        throw new TypeError(`extend replaces ${name} without its secret() mark`);
      }
    }
    const merged = { ...this.shape, ...added };
    const sides = other === undefined ? this.sides : joinSides(this.sides, other.sides);
    checkSides(merged, sides);
    return new Definition<Omit<S, keyof M> & M, P, H | H2>(
      merged,
      other === undefined ? this.rules : [...this.rules, ...other.rules],
      sides,
    );
  }

  requireTogether(
    names: readonly [keyof S & string, keyof S & string, ...(keyof S & string)[]],
  ): EnvDefinition<S, P, H> {
    checkNames(this.shape, names, 'requireTogether');
    if (names.length < 2)
      throw new TypeError('requireTogether ties at least two variables');
    return this.withRule({ kind: 'together', names });
  }

  requireWhen(
    condition: EnvCondition<S>,
    names: readonly [keyof S & string, ...(keyof S & string)[]],
  ): EnvDefinition<S, P, H> {
    checkNames(this.shape, names, 'requireWhen');
    if (names.length === 0)
      throw new TypeError('requireWhen requires at least one variable');
    const rule = conditionRule(condition, names);
    if (rule.kind === 'when-set' || rule.kind === 'when-equal') {
      checkNames(this.shape, [rule.condition], 'requireWhen');
      if (names.includes(rule.condition)) {
        throw new TypeError(`requireWhen makes ${rule.condition} depend on itself`);
      }
    }
    return this.withRule(rule);
  }

  check<const K extends keyof S & string>(
    names: readonly [K, ...K[]],
    passes: (values: EnvValues<Pick<S, K>>) => boolean,
    message: string,
  ): EnvDefinition<S, P, H> {
    checkNames(this.shape, names, 'check');
    if (names.length === 0) throw new TypeError('check reads at least one variable');
    if (message.trim() === '')
      throw new TypeError('check needs a message saying what is wrong');
    const subset = new Definition(pickKeys(this.shape, names), [], NO_SIDES);
    return this.withRule({
      kind: 'check',
      names,
      passes: (raw) => passes(subset.parse(raw)),
      message,
    });
  }

  parse(environment: EnvSource): EnvValues<S> {
    return this.validate(presentValues(Object.keys(this.shape), [environment]));
  }

  load(given: EnvLoadOptions = {}): EnvValues<S> {
    return this.loadWith(given, undefined);
  }

  handle(given: EnvHandleOptions = {}): EnvHandle<S> {
    const browser = visibleInBrowser(this.shape, this.sides);
    const onServer = runsOnServer(given.isServer);
    const declared = Object.keys(this.shape);
    return createEnvHandle<S>({
      names: onServer ? declared : browser,
      serverNames: new Set(
        onServer ? [] : declared.filter((name) => !browser.includes(name)),
      ),
      secretNames: new Set(this.secretNames()),
      allowOverride: given.allowOverride ?? false,
      load: (override) => {
        if (override !== undefined)
          checkNames(this.shape, Object.keys(override), 'override');
        return this.loadWith(given, override);
      },
    });
  }

  /** One load on the side this runs on, with `override` over every other source. */
  private loadWith(given: EnvLoadOptions, override: EnvSource | undefined): EnvValues<S> {
    if (!runsOnServer(given.isServer)) return this.loadInBrowser(given, override);
    const bundled = bundledValues();
    const raw = withOverride(
      {
        ...presentValues(Object.keys(this.shape), serverLayers(given)),
        // The bundle holds what the browser sees; the server renders with the same value.
        ...presentValues(browserNames(this.shape, this.sides), bundled ? [bundled] : []),
      },
      override,
    );
    return given.skipValidation ? this.unchecked(raw) : this.validate(raw);
  }

  /**
   * The browser's load: the values the bundler wrote in — the runtime's own
   * where none were, as in a test with a document — and the `fromPage` ones
   * from the page.
   */
  private loadInBrowser(
    given: EnvLoadOptions,
    override: EnvSource | undefined,
  ): EnvValues<S> {
    const browser = browserNames(this.shape, this.sides);
    const bundled = bundledValues();
    const page = [...this.sides.fromPage];
    const delivered = page.length > 0 ? deliveredPageValues() : undefined;
    const raw = withOverride(
      {
        ...presentValues(browser, [bundled ?? processEnvironment()]),
        ...presentValues(page, [delivered ?? {}]),
      },
      override,
    );
    const visible = new Set([...browser, ...page]);
    const serverNames = Object.keys(this.shape).filter((name) => !visible.has(name));
    if (given.skipValidation) {
      return guardServerVariables(this.unchecked(raw), new Set(serverNames));
    }
    try {
      return guardServerVariables(
        this.validateBrowser(visible, raw),
        new Set(serverNames),
      );
    } catch (error) {
      if (!EnvError.is(error)) throw error;
      const unsupplied = new Map<string, string>();
      if (bundled === undefined)
        for (const name of browser) unsupplied.set(name, NOT_BUNDLED);
      if (delivered === undefined)
        for (const name of page) unsupplied.set(name, NOT_ON_PAGE);
      if (unsupplied.size === 0) throw error;
      throw new EnvError(
        error.issues.map((issue) => {
          const message =
            issue.reason === 'missing' ? unsupplied.get(issue.name) : undefined;
          return message === undefined ? issue : { ...issue, message };
        }),
        { cause: error },
      );
    }
  }

  /** What a bundler's config takes from the server's sources: every declared value, and the browser ones as a `define`. */
  bundlerView(given: ServerSources): BundlerView {
    const declared = presentValues(Object.keys(this.shape), serverLayers(given));
    const browser = presentValues(browserNames(this.shape, this.sides), [declared]);
    return { declared, define: bundleDefine(browser) };
  }

  pageScript(options: ServerSources = {}): string {
    const page = [...this.sides.fromPage];
    if (page.length === 0) {
      throw new TypeError(
        'pageScript writes the fromPage variables, and this definition declares none',
      );
    }
    if (!runsOnServer(undefined)) {
      throw new TypeError(
        'pageScript runs on the server, where the values of the place are read',
      );
    }
    const raw = presentValues(page, serverLayers(options));
    this.validateBrowser(new Set(page), raw);
    return renderPageScript(raw);
  }

  secretNames(): readonly string[] {
    return Object.keys(this.shape).filter((name) => this.isSecret(name));
  }

  /**
   * Whether a variable is secret: marked, or named as one — never a variable the browser holds
   * (bundled, shared or brought by the page), whose value anyone can read, however it is named.
   */
  private isSecret(name: string): boolean {
    if (visibleInBrowser(this.shape, this.sides).includes(name)) return false;
    return isSecretVariable(name, this.shape[name] ?? z.never());
  }

  private withRule(rule: EnvRule): EnvDefinition<S, P, H> {
    return new Definition<S, P, H>(this.shape, [...this.rules, rule], this.sides);
  }

  /** The raw values as they are, with secrets hidden: `skipValidation`. */
  private unchecked(raw: Readonly<Record<string, string>>): EnvValues<S> {
    return envValuesAsDeclared(hideSecrets({ ...raw }, new Set(this.secretNames())));
  }

  /**
   * The browser's part: only its variables, and only the rules that read
   * nothing else. The server variables are absent, and the guard refuses them.
   */
  private validateBrowser(
    browser: ReadonlySet<string>,
    raw: Readonly<Record<string, string>>,
  ): EnvValues<S> {
    const shape: Record<string, z.ZodType> = {};
    for (const name of browser) {
      const schema = this.shape[name];
      if (schema !== undefined) shape[name] = schema;
    }
    const rules = this.rules.filter((rule) =>
      ruleNames(rule).every((name) => browser.has(name)),
    );
    const view = new Definition(shape, rules, NO_SIDES);
    return envValuesAsDeclared(view.validate(raw));
  }

  /**
   * A refused value's message. A secret variable's is never the schema's own:
   * a message derived from the value (a trimmed or coerced copy, a part of a
   * URL) cannot be found by searching for the raw value.
   */
  private invalidMessage(
    name: string,
    message: string,
    raw: Readonly<Record<string, string>>,
  ): string {
    if (this.isSecret(name)) return 'is not valid';
    return withoutValue(message, raw[name]);
  }

  private validate(raw: Readonly<Record<string, string>>): EnvValues<S> {
    const issues: EnvIssue[] = [];
    const refused = new Set<string>();
    const result = z.object(this.shape).safeParse(raw);
    if (!result.success) {
      for (const issue of result.error.issues) {
        const name = String(issue.path[0] ?? '');
        if (refused.has(name)) continue;
        refused.add(name);
        issues.push(
          name in raw
            ? {
                reason: 'invalid',
                name,
                message: this.invalidMessage(name, issue.message, raw),
              }
            : { reason: 'missing', name, message: 'is not set' },
        );
      }
    }
    issues.push(...checkRules(this.rules, { raw, shape: this.shape, refused }));
    if (!result.success || issues.length > 0) throw new EnvError(issues);
    return hideSecrets(result.data, new Set(this.secretNames()));
  }
}

/** Every declared value a bundler's config read, and the browser ones as the bundler's `define`. */
export interface BundlerView {
  readonly declared: Readonly<Record<string, string>>;
  readonly define: Readonly<Record<string, string>>;
}

/** `loadEnvForBundler`'s reading of `definition`; only a definition `defineEnv` made has one. */
export function bundlerViewOf(definition: object, sources: ServerSources): BundlerView {
  if (!(definition instanceof Definition)) {
    throw new TypeError('loadEnvForBundler takes a definition made by defineEnv');
  }
  return definition.bundlerView(sources);
}

/**
 * Declare an application's environment once: each variable's name and Zod
 * schema, and — for an application with a browser bundle — which variables
 * the browser holds, bundled or brought by the page. Roles take `pick`
 * projections; `load` validates;
 * `declareEnvVariables` feeds the project declaration.
 */
export function defineEnv<
  const S extends EnvShape,
  const P extends string = never,
  const H extends keyof S & string = never,
  const F extends keyof S & string = never,
>(shape: S, sides: EnvSidesOptions<P, H, F> = {}): EnvDefinition<S, P, H> {
  checkShape(shape);
  const split: EnvSides = {
    clientPrefix: sides.clientPrefix,
    shared: new Set(sides.shared),
    fromPage: new Set(sides.fromPage),
  };
  checkNames(shape, [...split.shared], 'shared');
  checkNames(shape, [...split.fromPage], 'fromPage');
  checkSides(shape, split);
  return new Definition({ ...shape }, [], split);
}
