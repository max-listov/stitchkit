import { isRecord } from '../../internal/typed';
import { type JsonSchemaField, jsonSchemaFields } from '../../json-schema/json-schema';
import { HELP_SHOWN_KEYWORDS } from '../../json-schema/keywords';
import { STANDARD_STRING_FORMATS } from '../../json-schema/string-format';
import { describeSchemaFields } from './args-fields';
import type { CliCommandPresentation } from './policy';

const GLOBAL_OPTIONS = [
  ['--json', 'Emit compact success/error JSON records (for scripts)'],
  ['--wait', 'Block-poll an async result to a terminal state'],
  ['--wait-timeout <s>', 'Override the --wait timeout in seconds'],
  ['--output-dir <dir>', 'Save the files a result names or carries into a directory'],
  ['--quiet', 'Suppress non-essential stderr output'],
  ['--dry-run', 'Print the resolved call without executing it'],
  ['--schema', 'Print the JSON Schema of a command input and output'],
  ['--help, -h', 'Show help for a command'],
  ['--help <text>', 'List only the commands matching a substring'],
  ['--count-by <field>', 'Count records per distinct value of a field'],
  ['--sum <field>', 'Total a numeric field, optionally grouped by --by'],
  ['--sort <field>', 'Order the records by a field, largest first'],
  ['--ascending', 'Flip --sort to smallest first'],
  ['--top <n>', 'Keep the n leading entries of the view asked for'],
  ['--table <a,b>', 'Render the named fields as an aligned table'],
] as const;

/** A human label for a flag's JSON-Schema type. */
function typeLabel(schema: Record<string, unknown>): string {
  if (HELP_SHOWN_KEYWORDS.has('enum') && Array.isArray(schema.enum)) {
    return schema.enum.join('|');
  }
  if (HELP_SHOWN_KEYWORDS.has('type')) {
    if (schema.type === 'array') return 'value';
    if (typeof schema.type === 'string') return schema.type;
  }
  return 'value';
}

function isPatternOnly(member: unknown): boolean {
  return (
    isRecord(member) &&
    typeof member.pattern === 'string' &&
    Object.keys(member).every((key) => key === 'pattern' || key === 'type')
  );
}

/** Bounds belong to this value; item/property constraints describe a different value. */
function constraintLabel(schema: Record<string, unknown>): string {
  const limits: string[] = [];
  // A format JSON Schema defines says the shape by name; the expression sent
  // beside it is hundreds of characters the name already says. Any other
  // format is a producer's own word (`starts_with`, `nanoid`), and there the
  // pattern is what tells the caller what to type.
  const format =
    HELP_SHOWN_KEYWORDS.has('format') && typeof schema.format === 'string'
      ? schema.format
      : undefined;
  const pattern =
    HELP_SHOWN_KEYWORDS.has('pattern') && typeof schema.pattern === 'string'
      ? schema.pattern
      : undefined;
  const named = format !== undefined && STANDARD_STRING_FORMATS.has(format);
  if (format !== undefined && (named || pattern === undefined)) {
    limits.push(format);
  } else if (pattern !== undefined) {
    limits.push(`pattern /${pattern}/`);
  }
  // Both emitted dialects (draft-07 and 2020-12) use numeric exclusive bounds,
  // not the boolean modifiers of draft-04. A zero bound is still a bound. An
  // integer schema always carries the safe-integer range; that is the type, not
  // a limit the author declared, so it is not printed.
  const bounds: readonly (readonly [string, string])[] = [
    ['minimum', '>='],
    ['exclusiveMinimum', '>'],
    ['maximum', '<='],
    ['exclusiveMaximum', '<'],
    ['minLength', 'length >='],
    ['maxLength', 'length <='],
    ['minItems', 'items >='],
    ['maxItems', 'items <='],
  ];
  for (const [keyword, label] of bounds) {
    if (!HELP_SHOWN_KEYWORDS.has(keyword)) continue;
    const bound = schema[keyword];
    if (typeof bound !== 'number') continue;
    if (schema.type === 'integer' && Math.abs(bound) === Number.MAX_SAFE_INTEGER)
      continue;
    limits.push(`${label}${bound}`);
  }
  const compositions: readonly (readonly [string, string, string])[] = [
    ['anyOf', 'any of', ' | '],
    ['oneOf', 'one of', ' | '],
    ['allOf', 'all of', ' & '],
  ];
  for (const [keyword, label, separator] of compositions) {
    if (!HELP_SHOWN_KEYWORDS.has(keyword)) continue;
    const members = schema[keyword];
    if (!Array.isArray(members)) continue;
    // Under a named format a member that only adds a pattern is the same shape
    // said again, as an expression.
    const stated =
      named && keyword === 'allOf'
        ? members.filter((member) => !isPatternOnly(member))
        : members;
    const branches = stated.map((member) => {
      const constraints = isRecord(member) ? constraintLabel(member) : '';
      const type = isRecord(member)
        ? typeLabel(member)
        : member === false
          ? 'no value'
          : 'any value';
      return { constraints, text: `${type}${constraints}` };
    });
    if (branches.every((branch) => branch.constraints === '')) continue;
    limits.push(`${label}: ${branches.map((branch) => branch.text).join(separator)}`);
  }
  return limits.length === 0 ? '' : ` [${limits.join(', ')}]`;
}

function fieldTypeLabel(schema: Record<string, unknown>): string {
  return `<${typeLabel(schema)}>${constraintLabel(schema)}`;
}

function nullableField(schema: Record<string, unknown>): boolean {
  if (schema.type === 'null') return true;
  if (Array.isArray(schema.type) && schema.type.includes('null')) return true;
  return (
    Array.isArray(schema.anyOf) &&
    schema.anyOf.some((member) => isRecord(member) && nullableField(member))
  );
}

function assignmentHelp(fields: readonly JsonSchemaField[]): string[] {
  const example = fields.find((field) => nullableField(field.schema))?.name;
  return [
    'Assign a whole JSON value with --field:=JSON; the declared schema still validates it.',
    'Take a value from a UTF-8 file with --field@=FILE, or JSON with --field:@=FILE.',
    ...(example === undefined
      ? []
      : [`JSON null: --${example}:=null. The literal string stays --${example} null.`]),
  ];
}

function padRight(text: string, width: number): string {
  return text.length >= width ? text : text + ' '.repeat(width - text.length);
}

/**
 * A terse one-line command summary for the top-level help — the first sentence
 * of the (model-facing, often long) `desc`, capped. The full `desc` shows under
 * `<app> <command> --help`.
 */
function summarize(desc: string): string {
  const firstLine = desc.split('\n')[0]?.trim() ?? '';
  const firstSentence = firstLine.split('. ')[0]?.trim() ?? firstLine;
  const max = 72;
  return firstSentence.length > max
    ? `${firstSentence.slice(0, max - 1).trimEnd()}…`
    : firstSentence;
}

/** The application's own global options, rendered like the framework's own. */
function applicationOptionLines(fields: readonly JsonSchemaField[]): string[] {
  if (fields.length === 0) return [];
  const labels = new Map(
    fields.map((field) => [
      field.name,
      `--${field.name} ${fieldTypeLabel(field.schema)}`,
    ]),
  );
  const width = Math.max(...fields.map((field) => labels.get(field.name)?.length ?? 0));
  return [
    '',
    'Application options:',
    ...fields.map((field) =>
      `  ${padRight(labels.get(field.name) ?? `--${field.name}`, width)}  ${field.description ?? ''}`.trimEnd(),
    ),
  ];
}

/**
 * Commands matching a substring, by name or by description.
 *
 * A discovered surface can be two hundred commands, at which point the full list
 * stops being an answer: it scrolls past a person and costs an agent the same
 * context an unfiltered result would. The description is searched too, because
 * the word someone knows is often in the sentence rather than the name.
 */
export function filterCommands(
  commands: Map<string, CliCommandPresentation>,
  filter: string,
): Map<string, CliCommandPresentation> {
  const needle = filter.toLowerCase();
  return new Map(
    [...commands].filter(
      ([command, descriptor]) =>
        command.toLowerCase().includes(needle) ||
        descriptor.description.toLowerCase().includes(needle),
    ),
  );
}

export function renderTopHelp(input: {
  name: string;
  version: string;
  /** How to work with the program as a whole. */
  instructions?: string;
  commands: Map<string, CliCommandPresentation>;
  defaultCommand?: string;
  applicationOptions: readonly JsonSchemaField[];
  /** Why the managed surface is missing from this listing, when it is. */
  unavailable?: string;
  /** Narrow the listing; the counted line says what was left out. */
  filter?: string;
}): string {
  const { name, version, defaultCommand } = input;
  const commands =
    input.filter === undefined
      ? input.commands
      : filterCommands(input.commands, input.filter);
  const lines = [
    `${name} ${version}`,
    '',
    `Usage: ${name} ${defaultCommand ? '[command]' : '<command>'} [args] [--flags]`,
    '',
    // A filtered listing answers one question about the commands.
    ...(input.instructions === undefined || input.filter !== undefined
      ? []
      : [input.instructions.trim(), '']),
    input.filter === undefined
      ? 'Commands:'
      : `Commands matching "${input.filter}" (${commands.size} of ${input.commands.size}):`,
  ];
  const width = Math.max(0, ...[...commands.keys()].map((key) => key.length));
  for (const [command, descriptor] of commands) {
    lines.push(
      `  ${padRight(command, width)}  ${summarize(descriptor.description)}${command === defaultCommand ? ' (default)' : ''}${descriptor.unavailableReason !== undefined ? ' [unavailable]' : ''}`,
    );
    if (descriptor.unavailableReason !== undefined) {
      lines.push(`    Unavailable: ${descriptor.unavailableReason}`);
    }
  }
  // Naming the reason is the whole point: a command list that silently lost
  // most of itself reads as a CLI that never had those commands.
  if (input.unavailable !== undefined) {
    lines.push('', `Managed commands are unavailable: ${input.unavailable}`);
  }
  // A filtered listing is an answer to one question; repeating the whole option
  // table under it would bury the answer the reader asked for.
  if (input.filter !== undefined) {
    lines.push('', `Run "${name} <command> --help" for command-specific flags.`);
    return `${lines.join('\n')}\n`;
  }
  lines.push('', 'Global options:');
  const optWidth = Math.max(...GLOBAL_OPTIONS.map(([flag]) => flag.length));
  for (const [flag, desc] of GLOBAL_OPTIONS)
    lines.push(`  ${padRight(flag, optWidth)}  ${desc}`);
  lines.push(...applicationOptionLines(input.applicationOptions));
  lines.push('', ...assignmentHelp(input.applicationOptions));
  lines.push('', `Run "${name} <command> --help" for command-specific flags.`);
  return `${lines.join('\n')}\n`;
}

export function renderCommandHelp(
  { name, instructions }: { readonly name: string; readonly instructions?: string },
  command: string,
  descriptor: CliCommandPresentation,
  applicationOptions: readonly JsonSchemaField[] = [],
): string {
  const fields = jsonSchemaFields(descriptor.presentationSchema);
  const fieldsByName = new Map(fields.map((field) => [field.name, field]));
  const kinds = describeSchemaFields(descriptor.argumentSchema);
  const positionals: JsonSchemaField[] = [];
  const positionalNames =
    descriptor.positionals ??
    [...kinds]
      .filter(([, info]) => info.kind !== 'boolean')
      .map(([fieldName]) => fieldName);
  for (const fieldName of positionalNames) {
    const field = fieldsByName.get(fieldName);
    if (field) positionals.push(field);
  }
  // Only an explicit policy makes a trailing array field variadic, so only
  // there does the usage line promise a list.
  const variadicTail =
    descriptor.positionals !== undefined &&
    kinds.get(descriptor.positionals[descriptor.positionals.length - 1] ?? '')?.kind ===
      'array'
      ? descriptor.positionals[descriptor.positionals.length - 1]
      : undefined;
  const positionalSyntax = new Map(
    positionals.map((field) => {
      const label = field.name === variadicTail ? `${field.name}...` : field.name;
      return [field.name, field.required ? `<${label}>` : `[${label}]`];
    }),
  );
  const usage = [
    `Usage: ${name} ${command}`,
    ...positionals.map((field) => positionalSyntax.get(field.name) ?? field.name),
    '[--flags]',
  ].join(' ');
  const lines = [descriptor.description, '', usage, ''];
  if (descriptor.unavailableReason !== undefined) {
    lines.push(`Unavailable: ${descriptor.unavailableReason}`, '');
  }
  if (descriptor.ownDryRun) {
    lines.push(
      '--dry-run answers with the plan of this command and changes nothing.',
      '',
    );
  }
  if (fields.length > 0) {
    lines.push('Arguments:');
    const labels = new Map(
      fields.map((field) => {
        const positional = positionalSyntax.get(field.name);
        const alias = descriptor.aliases.get(field.name);
        const option = alias ? `-${alias}, --${field.name}` : `--${field.name}`;
        return [field.name, positional ? `${positional} | ${option}` : option];
      }),
    );
    const width = Math.max(...fields.map((field) => labels.get(field.name)?.length ?? 0));
    for (const f of fields) {
      const req = f.required ? ' (required)' : '';
      const desc = f.description ? ` — ${f.description}` : '';
      const label = labels.get(f.name) ?? `--${f.name}`;
      lines.push(`  ${padRight(label, width)}  ${fieldTypeLabel(f.schema)}${req}${desc}`);
    }
    const flag = [...kinds].find(([, info]) => info.kind === 'boolean')?.[0];
    if (flag !== undefined) {
      lines.push(
        '',
        `A boolean flag is on alone or takes true/false: --${flag}, --${flag} false, --no-${flag}`,
      );
    }
    const arrays = [...kinds].filter(([, info]) => info.kind === 'array');
    for (const [field] of arrays) {
      lines.push(
        '',
        `Repeat --${field} <value> for each element, or assign the whole array with --${field}:=JSON.`,
      );
    }
    if (arrays.length > 0 && descriptor.positionals === undefined) {
      lines.push(
        'Array options cannot be combined with automatic positional arguments; name other fields with flags.',
      );
    }
    lines.push('', ...assignmentHelp(fields), '');
  }
  const applicationLines = applicationOptionLines(applicationOptions);
  if (applicationLines.length > 0) lines.push(...applicationLines.slice(1), '');
  if (instructions !== undefined)
    lines.push(`Run "${name} --help" for how to work with ${name}.`, '');
  return `${lines.join('\n')}\n`;
}
