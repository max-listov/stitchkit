/**
 * Turn a CLI `argv` slice into the flat argument object `executeToolMethod`
 * parses — the CLI transport's front half, the counterpart of how the HTTP
 * transport slices a `Request`.
 *
 * Two jobs the other transports never face:
 *  1. **Reserved options.** `--json`, `--wait`, `--output-dir`, … are CLI
 *     behaviour, not tool arguments — they are stripped before the rest is read
 *     as tool args.
 *  2. **String → typed coercion.** Every argv token is a string; the tool's Zod
 *     schema says what each field should be. We coerce primitives here
 *     (`--count 5` → `5`, `--flag` → `true`) and leave array / object values as
 *     strings for `executeToolMethod`'s `coerceJson` pass (the same path the MCP
 *     transport uses for an LLM's double-serialized JSON).
 *
 * The advertised schema is never mutated — coercion operates on the arguments,
 * so a CLI call validates against the exact same contract schema an HTTP or MCP
 * call does (ADR 0014 parity).
 */
import type { z } from 'zod';
import { buildToolPresentationSchema } from '../schema/presentation';
import { assignedValues, coerceCliFieldValue } from './args-assignment';
import {
  coerceField,
  describeSchemaFields,
  describeSchemaPath,
  type FieldInfo,
  looseCoerce,
  setNested,
} from './args-fields';
import {
  answersBeforeArguments,
  type CliFrameworkOptions,
  scanCliArgv,
} from './args-scan';
import { type CliTokens, readCliTokens } from './args-tokens';
import { type CliResultView, resolveCliView } from './args-view';

import { CliArgumentError } from './argument-error';
import { type CliCommandSettings, requiredFirst } from './policy';

type FieldResolver = (name: string) => FieldInfo | undefined;

/** CLI-behaviour flags, parsed out of argv before the tool arguments. */
export interface CliRunOptions {
  /** `--json` — emit compact success/error JSON records for scripts. */
  json: boolean;
  /** `--wait` — block-poll an async result to a terminal state. */
  wait: boolean;
  /** `--wait-timeout <seconds>` — override the poll timeout. */
  waitTimeout?: number;
  /** `--output-dir <dir>` — save the files a result names or carries into this directory. */
  outputDir?: string;
  /** `--quiet` — suppress non-essential stderr chatter. */
  quiet: boolean;
  /** `--dry-run` — print the resolved call instead of executing it. */
  dryRun: boolean;
  /** `--help` / `-h` — print usage for the command. */
  help: boolean;
  /** `--schema` — print the command's input and output JSON Schema instead of running it. */
  schema: boolean;
  /** `--count-by` / `--sum` / `--top` / `--table` — aggregate instead of the collection. */
  view?: CliResultView;
}

export interface ParsedCliArgs {
  /** The flat tool-argument object handed to `executeToolMethod`. */
  toolArgs: Record<string, unknown>;
  /** The CLI-behaviour flags. */
  options: CliRunOptions;
}

/**
 * Phase two: build the argument object from the sorted tokens — positionals
 * into their fields, flags coerced to their field kinds, dotted paths nested.
 */
function buildToolArgs(
  tokens: CliTokens,
  fields: ReturnType<typeof describeSchemaFields>,
  fieldFor: FieldResolver,
  declaredPositionals: readonly string[] | undefined,
  allowUnknown: boolean,
): Record<string, unknown> {
  const { flags, assigned, literalBooleanFlags, positionals } = tokens;
  // Without an explicit positional policy, a bare token beside an array flag
  // could be its next element or an unrelated schema-order field. Refuse before
  // assigning either meaning; aliases and dotted leaves use the same resolver.
  if (declaredPositionals === undefined && positionals.length > 0) {
    const arrayFlag = [...flags.keys()].find((key) => fieldFor(key)?.kind === 'array');
    if (arrayFlag !== undefined) {
      throw new CliArgumentError(
        `--${arrayFlag} cannot be combined with automatic positional arguments. Repeat --${arrayFlag} for each element or use --${arrayFlag}:=JSON; name other fields with flags, or declare a positional policy.`,
      );
    }
  }
  // ── Build the tool-argument object ──
  const toolArgs: Record<string, unknown> = {};

  // Positionals fill non-boolean fields in declaration order, skipping any the
  // caller already set with a flag.
  const fillable =
    declaredPositionals === undefined
      ? [...fields.entries()]
          .filter(([, info]) => info.kind !== 'boolean')
          .map(([name]) => name)
      : [...declaredPositionals];
  // A trailing ARRAY field swallows every remaining token — `handoff proj a.md
  // b.md` instead of `--files '["a.md","b.md"]'`. Only an EXPLICIT positional
  // policy opts into this: under the automatic schema order an array field is
  // just one more field in the list, and making it variadic there would turn a
  // caller's extra token from a loud `Unexpected positional argument` into a
  // silent element of some unrelated array.
  const variadicTail =
    declaredPositionals !== undefined &&
    fields.get(fillable[fillable.length - 1] ?? '')?.kind === 'array'
      ? fillable[fillable.length - 1]
      : undefined;
  let pi = 0;
  for (const key of fillable) {
    if (pi >= positionals.length) break;
    if (key === variadicTail) {
      // Both forms at once has no defensible meaning — one of the two lists
      // would silently win, and which one would depend on argument order.
      if (flags.has(key)) {
        throw new CliArgumentError(
          `--${key} conflicts with the positional values for "${key}" — pass one form, not both`,
        );
      }
      toolArgs[key] = coerceField(fields.get(key), positionals.slice(pi), `<${key}>`);
      pi = positionals.length;
      break;
    }
    if (flags.has(key)) continue;
    const value = positionals[pi++];
    if (value !== undefined) {
      toolArgs[key] = coerceField(fields.get(key), [value], `<${key}>`);
    }
  }
  if (pi < positionals.length) {
    throw new CliArgumentError(`Unexpected positional argument "${positionals[pi]}"`, {
      reason: 'Unexpected positional argument',
    });
  }

  // A plain `--meta {json}` and a dotted `--meta.a` fight over the same root:
  // whichever ran last would silently destroy the other, making the RESULT
  // depend on argument order. Refuse the combination outright.
  const dottedRoots = new Map<string, string>();
  for (const key of flags.keys()) {
    const dot = key.indexOf('.');
    const exactLiteralBoolean = literalBooleanFlags.has(key) && fields.has(key);
    if (dot > 0 && !exactLiteralBoolean) {
      dottedRoots.set(key.slice(0, dot), key);
    }
  }
  for (const [root, dotted] of dottedRoots) {
    if (flags.has(root)) {
      throw new CliArgumentError(
        `--${root} conflicts with --${dotted} — pass one form, not both`,
      );
    }
  }

  for (const key of assigned.json) {
    for (const other of flags.keys()) {
      if (other.startsWith(`${key}.`) || key.startsWith(`${other}.`)) {
        throw new CliArgumentError(
          `--${key} conflicts with --${other} — pass one form, not both`,
        );
      }
    }
  }

  for (const [key, values] of flags) {
    const info = fieldFor(key);
    // Presence and aliases address an exact boolean field; canonical inline
    // dotted options retain the nested-path grammar of value options.
    const exactLiteralBoolean = literalBooleanFlags.has(key) && fields.has(key);
    if (key.includes('.') && !exactLiteralBoolean) {
      const root = key.split('.')[0] ?? key;
      const value =
        !assigned.json.has(key) && info === undefined && allowUnknown && !fields.has(root)
          ? looseCoerce(assignedValues(key, values, assigned)[0] ?? '')
          : coerceCliFieldValue(info, key, values, assigned);
      setNested(toolArgs, key.split('.'), value);
      continue;
    }
    toolArgs[key] = coerceCliFieldValue(info, key, values, assigned);
  }
  return toolArgs;
}

/** What `parseCliArgs` reads a command's argv with besides its schema: its third parameter. */
type CliParseConfig = NonNullable<Parameters<typeof parseCliArgs>[2]>;

/** The run options a scan of the line read. */
export function cliRunOptions(framework: CliFrameworkOptions): CliRunOptions {
  return {
    json: framework.json,
    wait: framework.wait,
    quiet: framework.quiet,
    dryRun: framework.dryRun,
    help: framework.help,
    schema: framework.schema,
    ...(framework.waitTimeout !== undefined && { waitTimeout: framework.waitTimeout }),
    ...(framework.outputDir !== undefined && { outputDir: framework.outputDir }),
    ...(framework.view !== undefined && { view: framework.view }),
  };
}

/**
 * Parse one command's argv against its schema: lexical/coerced flags, explicit
 * `--field:=JSON`, a value from a file with `--field@=FILE`, dotted paths, boolean presence, declared positionals, and
 * optional `separatedBefore` boundaries where lifted tokens split adjacent slots.
 *
 * The grammar is the one `createCli` reads a command with: a pure boolean field
 * written inline (`--verbose=maybe`) takes only a boolean word and refuses any
 * other with `CliArgumentError`, as a malformed framework flag does. A line that
 * asks for help or `--schema` is answered before its arguments, as `createCli`
 * answers it: when they cannot be read, `toolArgs` is empty instead of a refusal.
 */
export function parseCliArgs(
  argv: string[],
  schema: z.ZodType | undefined,
  config: {
    allowUnknown?: boolean;
    knownFields?: readonly string[];
    aliases?: ReadonlyMap<string, string>;
    /** The fields bare words fill, in order, or `'required-first'` as in `commandSettings`. */
    positionals?: CliCommandSettings['positionals'];
    separatedBefore?: ReadonlySet<number>;
  } = {},
): ParsedCliArgs {
  try {
    return parseCommandArgv(argv, schema, config);
  } catch (error) {
    if (!(error instanceof CliArgumentError)) throw error;
    const scan = scanCliArgv(argv, {
      afterCommand: true,
      separatedBefore: config.separatedBefore,
    });
    if (!answersBeforeArguments(scan)) throw error;
    return { toolArgs: {}, options: cliRunOptions(scan.framework) };
  }
}

function requiredFirstOf(schema: z.ZodType | undefined): readonly string[] {
  if (schema === undefined) return [];
  return requiredFirst({
    argumentSchema: schema,
    presentationSchema: buildToolPresentationSchema({
      inputSchema: schema,
      unrepresentable: 'any',
    }),
  });
}

function parseCommandArgv(
  argv: string[],
  schema: z.ZodType | undefined,
  config: CliParseConfig,
): ParsedCliArgs {
  const fields = describeSchemaFields(schema);
  for (const name of config.knownFields ?? []) {
    if (!fields.has(name)) fields.set(name, { kind: 'other' });
  }
  const fieldFor: FieldResolver = (name) =>
    fields.get(name) ??
    (name.includes('.') ? describeSchemaPath(schema, name.split('.')) : undefined);
  const tokens = readCliTokens(argv, fields, fieldFor, config);
  const { options } = tokens;
  const view = resolveCliView(tokens.viewFlags, tokens.ascending);
  if (view) options.view = view;
  const positionals =
    config.positionals === 'required-first'
      ? requiredFirstOf(schema)
      : config.positionals;
  return {
    toolArgs: buildToolArgs(
      tokens,
      fields,
      fieldFor,
      positionals,
      config.allowUnknown === true,
    ),
    options,
  };
}

/** The application's own global options, lifted out of one invocation's argv. */
export interface CliGlobalOptionsParse {
  /**
   * argv with the application-global tokens removed, ready for routing; a `--` before the
   * command stays, so the router refuses the line as `createCli` does. Empty (`[]`) when
   * `error` is set.
   */
  argv: string[];
  /** The validated values, as the application's own schema types them. */
  globals: Record<string, unknown>;
  /**
   * Indices in `argv` before which an application global was lifted between a bare option and
   * a value-shaped token; omitted when empty. Hand it to `routeCliArgv` with `argv`.
   */
  separatedBefore?: ReadonlySet<number>;
  /**
   * Refusal when an application global option is malformed or when lifting a global broke
   * the boundary between a bare framework boolean and `true`/`false`. Returned as a field
   * instead of thrown so callers can inspect globals and hand refusal rendering to `createCli`.
   */
  error?: CliArgumentError;
}

/**
 * Lift the APPLICATION's global options out of argv, wherever they stand.
 *
 * Thin projection over the single-pass invocation scanner (`scanCliInvocation`),
 * preserving the `argv`/`globals` shape for consumers that lift globals before
 * routing. Reports parse refusals in `error` (never via a throwing getter), and
 * suppresses errors when help, `--version`, or `--schema` answers the line first.
 */
export function extractCliGlobalOptions(
  argv: readonly string[],
  schema: z.ZodObject | undefined,
): CliGlobalOptionsParse {
  if (schema === undefined) return { argv: [...argv], globals: {} };
  let result: ReturnType<typeof scanCliArgv>;
  try {
    result = scanCliArgv(argv, { appGlobals: schema });
  } catch (error) {
    if (error instanceof CliArgumentError) {
      return { argv: [], globals: {}, error };
    }
    throw error;
  }
  const early = answersBeforeArguments(result);
  const error = early ? undefined : (result.appGlobalError ?? result.liftedBoundaryError);
  if (error !== undefined) {
    return {
      argv: [],
      globals: result.globals,
      error,
    };
  }
  return {
    argv: result.withoutGlobals,
    globals: result.globals,
    ...(result.separatedBeforeGlobals.size > 0 && {
      separatedBefore: result.separatedBeforeGlobals,
    }),
  };
}
