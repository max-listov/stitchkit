/** How the CLI refuses a command line: what is wrong with it, and what to type instead. */
import { type JsonSchemaField, jsonSchemaFields } from '../../json-schema/json-schema';
import { RESERVED_CLI_OPTIONS } from './args-classify';
import { describeSchemaFields, type FieldInfo } from './args-fields';
import type { CliArgumentError } from './argument-error';
import { type CliWriters, type EmitOptions, emitOptionsFor, emitResult } from './format';
import { didYouMean, nearestNames } from './nearest-name';
import type { CliCommandPresentation } from './policy';

/** The exit code of a command line that was refused before anything ran. */
const USAGE_EXIT_CODE = 2;

export interface CliLineRefusal {
  readonly message: string;
  /** The message without the value it quotes, for the step; the message itself when it quotes none. */
  readonly reason?: string;
  /** The next step. */
  readonly hint?: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

/** Answers a refused line, as a sentence or with `--json` as an error record, and returns its exit code. */
export function refuseCommandLine(
  config: Omit<EmitOptions, 'json' | 'toolName'>,
  writers: CliWriters,
  { command, json }: { readonly command: string; readonly json: boolean },
  { message, hint, details }: CliLineRefusal,
): number {
  if (json) {
    emitResult(
      {
        ok: false,
        code: 'BAD_REQUEST',
        retryable: false,
        details: { message, ...details },
        ...(hint !== undefined && { hint }),
      },
      writers,
      emitOptionsFor(config, true, command),
    );
  } else writers.stderr(hint === undefined ? `${message}\n` : `${message}. ${hint}\n`);
  return USAGE_EXIT_CODE;
}

/** An option the command requires, written so that the parser reads its value as the schema declares it. */
function requiredOption(
  name: string,
  { kind, elementKind }: Partial<FieldInfo> = {},
): string {
  if (kind === 'boolean') return `--${name} <true|false>`;
  if (kind === 'object' || elementKind === 'object') return `--${name}:=<JSON>`;
  return `--${name} <value>`;
}

/**
 * The refusal of a command's arguments. An unknown option names the nearest, and the call with everything
 * the command requires follows. It is written from the schema alone: what was typed may be a secret.
 */
export function argumentRefusal(
  error: CliArgumentError,
  {
    app,
    applicationOptions,
    command,
    descriptor,
  }: {
    readonly app: string;
    readonly applicationOptions: readonly JsonSchemaField[];
    readonly command: string;
    readonly descriptor: CliCommandPresentation;
  },
): CliLineRefusal {
  const { message, reason, unknownOption } = error;
  if (unknownOption === undefined) return { message, reason };
  // What `--help` shows, and nothing else the schema knows.
  const fields = jsonSchemaFields(descriptor.presentationSchema);
  // `--filtr.status` is a mistake in the first word: the rest of the path stays as it was typed.
  const [root = unknownOption, ...path] = unknownOption.split('.');
  const flag = (name: string): string => `--${[name, ...path].join('.')}`;
  const own = nearestNames(root, [
    ...fields.map(({ name }) => name),
    ...(root.startsWith('no-')
      ? fields
          .filter(({ schema }) => schema.type === 'boolean')
          .map(({ name }) => `no-${name}`)
      : []),
  ]);
  // The options every command has come second: `--topic` is this command's `--topicId`, not `--top`.
  const nearest = (
    own.length > 0
      ? own
      : nearestNames(root, [
          ...applicationOptions.map(({ name }) => name),
          ...RESERVED_CLI_OPTIONS,
        ])
  ).map(flag);
  const required = fields.filter((field) => field.required).map(({ name }) => name);
  const kinds = describeSchemaFields(descriptor.argumentSchema);
  const call =
    required.length > 0
      ? [
          app,
          command,
          ...required.map((name) => requiredOption(name, kinds.get(name))),
        ].join(' ')
      : undefined;
  const hint = [
    ...(nearest.length > 0 ? [didYouMean(nearest)] : []),
    ...(call !== undefined ? [`The whole call is "${call}".`] : []),
    `Run "${app} ${command} --help" for its options.`,
  ].join(' ');
  const details = {
    ...(nearest.length > 0 && { didYouMean: nearest }),
    ...(call !== undefined && { required: required.map((name) => `--${name}`), call }),
  };
  return { message, hint, ...(Object.keys(details).length > 0 && { details }) };
}
