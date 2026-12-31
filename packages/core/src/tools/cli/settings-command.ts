/** The settings of a program as one command: look, change, return to the default. */
import { z } from 'zod';
import { AppError } from '../../contract/errors';
import { safeJsonParse } from '../../internal/safe-json';
import { isRecord } from '../../internal/typed';
import { SettingKindSchema, SettingPartSchema } from '../../program/setting-kind';
import {
  type AnyProgramSettings,
  type SettingAssignment,
  type SettingChanged,
  type SettingDefinition,
  type SettingState,
  SettingsError,
} from '../../program/settings-types';
import { unwrapZodWrappers } from '../schema/schema';
import { parseCliArgs } from './args';
import { CliArgumentError } from './argument-error';
import {
  type CliCommandContext,
  type CliCommandDefinitionWithOutput,
  defineCliCommand,
} from './command';
import { readSecret, type SecretInputStream } from './secret';

const RecordSchema = z.object({
  name: z.string(),
  key: z.string().optional(),
  from: z.unknown().optional(),
  to: z.unknown().optional(),
  secret: z.literal(true).optional(),
  restart: z.literal(true).optional(),
  opens: z.literal(true).optional(),
});

/** What the command answers: the settings that were asked for, and what was changed or would be. */
export const SettingsCommandOutputSchema = z.object({
  settings: z.array(
    z.object({
      name: z.string(),
      changes: z.string(),
      restart: z.boolean(),
      secret: z.boolean(),
      set: z.boolean(),
      value: z.unknown().optional(),
      default: z.unknown().optional(),
      problem: z.string().optional(),
      last: RecordSchema.extend({
        at: z.string(),
        by: z.string(),
        why: z.string(),
      }).optional(),
      title: z.string().optional(),
      place: z.object({ page: z.string(), section: z.string().optional() }).optional(),
      kind: SettingKindSchema,
      parts: z.array(SettingPartSchema).optional(),
    }),
  ),
  changed: z.array(RecordSchema).optional(),
  warnings: z.array(z.string()).optional(),
  /** `false` for `--dry-run`: the change was checked and not made. */
  applied: z.boolean().optional(),
});

type Answer = z.output<typeof SettingsCommandOutputSchema>;

const InputSchema = z.object({
  name: z.string().optional().describe('The setting. Without it all of them are shown'),
  key: z
    .string()
    .optional()
    .describe(
      'An entry of a setting that has entries; for any other setting its new value',
    ),
  value: z.string().optional().describe('The new value, or the new value of the entry'),
  why: z.string().optional().describe('Why it is changed; the journal keeps it'),
  reset: z.boolean().optional().describe('Return to the default, or delete the entry'),
});
type Input = z.output<typeof InputSchema>;

export interface SettingsCommandOptions {
  /** The name of the command. Default: `settings`. */
  readonly name?: string;
  /** Where the value of a secret is typed or piped. Default: `process.stdin`. */
  readonly input?: SecretInputStream;
}

const refuse = (message: string) =>
  new AppError('BAD_REQUEST', { status: 400, message, retryable: false });

/** The schema of one entry, or `undefined` for a setting that is one value. */
function entrySchema({ schema }: SettingDefinition, key: string): z.ZodType | undefined {
  const base = unwrapZodWrappers(schema);
  if (base instanceof z.ZodObject) return base.shape[key] ?? z.unknown();
  if (base instanceof z.ZodRecord)
    return base.valueType instanceof z.ZodType ? base.valueType : z.unknown();
  return undefined;
}

/** Whether the text of the line is the whole value, written as JSON. */
function isWholeJson(text: string, schema: z.core.$ZodType): boolean {
  const base = unwrapZodWrappers(schema);
  if (base instanceof z.ZodUnion) {
    // Such a setting may be a plain word as well, so the text itself says which it is.
    if (!base.def.options.some((option) => isWholeJson(text, option))) return false;
    try {
      const value = safeJsonParse(text);
      return typeof value === 'object' && value !== null;
    } catch {
      return false;
    }
  }
  return [z.ZodArray, z.ZodObject, z.ZodRecord, z.ZodTuple].some(
    (type) => base instanceof type,
  );
}

/** Text of the line as the schema wants it, by the same reading as any option of a command. */
function typedValue(name: string, text: string, schema: z.ZodType): unknown {
  // A list on a line is one element for each option; here the text is the whole value.
  const whole = isWholeJson(text, schema);
  const option = `--value${whole ? ':' : ''}=${text}`;
  try {
    return parseCliArgs([option], z.object({ value: schema })).toolArgs.value;
  } catch (error) {
    if (error instanceof CliArgumentError)
      throw refuse(error.message.replace('--value', name));
    throw error;
  }
}

function definitionOf(settings: AnyProgramSettings, name: string): SettingDefinition {
  const known = settings.definitions;
  const definition = Object.hasOwn(known, name) ? known[name] : undefined;
  if (definition !== undefined) return definition;
  throw refuse(
    `There is no setting "${name}". The settings are: ${Object.keys(known).join(', ')}`,
  );
}

async function assignmentOf(
  settings: AnyProgramSettings,
  name: string,
  input: Input,
  options: SettingsCommandOptions,
): Promise<SettingAssignment | undefined> {
  const definition = definitionOf(settings, name);
  const secret = settings.list().find((state) => state.name === name)?.secret === true;
  const hasEntries = entrySchema(definition, '') !== undefined;
  const key = hasEntries ? input.key : undefined;
  const text = hasEntries ? input.value : (input.value ?? input.key);
  const entry = key === undefined ? {} : { key };
  if (input.reset) {
    if (text !== undefined) throw refuse(`--reset of ${name} takes no value`);
    return { name, ...entry, reset: true };
  }
  if (secret) {
    if (text !== undefined || key !== undefined)
      throw refuse(
        `${name} is a secret: leave the value out, and type it when asked or pipe it in`,
      );
    if (input.why === undefined) return undefined;
    const value = await readSecret({ prompt: `${name}: `, input: options.input });
    return { name, value };
  }
  if (text === undefined) {
    if (input.why !== undefined) throw refuse(`${name} was given no value`);
    return undefined;
  }
  const schema = key === undefined ? definition.schema : entrySchema(definition, key);
  return { name, ...entry, value: typedValue(name, text, schema ?? definition.schema) };
}

const shown = (value: unknown) =>
  value === undefined
    ? 'not set'
    : typeof value === 'string'
      ? value
      : JSON.stringify(value);

function lineOf(state: SettingState | Answer['settings'][number]): string {
  if (state.problem !== undefined)
    return `${state.name}: cannot be read — ${state.problem}`;
  if (state.secret) return `${state.name}: ${state.set ? 'set, hidden' : 'not set'}`;
  return `${state.name}: ${shown(state.value)}${state.set ? '' : ' (default)'}`;
}

function changeLine(change: SettingChanged): string {
  const name = [change.name, change.key].filter((part) => part !== undefined).join(' ');
  const what = change.secret
    ? 'a new secret value'
    : `${shown(change.from)} → ${shown(change.to)}`;
  return [
    `${name}: ${what}`,
    ...(change.opens ? ['It gives more rights than before'] : []),
    ...(change.restart ? ['Restart the program to use it'] : []),
  ].join('. ');
}

function textOf({ settings, changed, warnings = [], applied }: Answer): string {
  if (changed !== undefined) {
    const lines =
      changed.length === 0
        ? ['Nothing to change: it is so already']
        : changed.map(changeLine);
    return [
      ...(applied ? [] : ['Not changed, this is the plan:']),
      ...lines,
      ...warnings.map((warning) => `Warning: ${warning}`),
    ].join('\n');
  }
  return settings
    .map((state) => {
      const { last } = state;
      return [
        lineOf(state),
        `  ${state.changes}${state.restart ? '. Takes effect after a restart' : ''}`,
        ...(settings.length === 1 && last
          ? [`  Changed ${last.at} by ${last.by}: ${last.why}`]
          : []),
      ].join('\n');
    })
    .join('\n');
}

/**
 * `<program> settings` over {@link AnyProgramSettings}: all the settings, one of them, a new value
 * with `--why`, `--reset`, and `--dry-run` that checks a change and does not make it. The value of a
 * secret is typed without an echo or piped in, never taken from the line, and never shown.
 */
export function defineSettingsCommand(
  settings: AnyProgramSettings,
  options: SettingsCommandOptions = {},
): CliCommandDefinitionWithOutput<
  typeof InputSchema,
  typeof SettingsCommandOutputSchema
> {
  const answer = async (
    { input }: CliCommandContext<typeof InputSchema>,
    applied: boolean,
  ): Promise<Answer> => {
    const { name } = input;
    try {
      const change =
        name === undefined
          ? undefined
          : await assignmentOf(settings, name, input, options);
      if (change === undefined) {
        const states = settings.list();
        const asked = states.filter((state) => name === undefined || state.name === name);
        return { settings: asked.map((state) => ({ ...entryState(state, input.key) })) };
      }
      if (applied && !input.why?.trim())
        throw refuse(`Say why ${name} is changed: --why "…". The journal keeps it`);
      const outcome = applied
        ? await settings.change([change], { why: input.why ?? '' })
        : await settings.plan([change]);
      return {
        settings: settings.list().filter((state) => state.name === name),
        changed: [...outcome.changed],
        warnings: [...outcome.warnings],
        applied,
      };
    } catch (error) {
      if (error instanceof SettingsError) throw refuse(error.message);
      throw error;
    }
  };
  return defineCliCommand({
    name: options.name ?? 'settings',
    description: 'Show the settings of this program, or change one',
    input: InputSchema,
    output: SettingsCommandOutputSchema,
    handler: (context) => answer(context, true),
    dryRun: (context) => answer(context, false),
    present: ({ result, options: { json } }) =>
      `${json ? JSON.stringify(result) : textOf(result)}\n`,
  });
}

/** One entry of a setting, when the line asks for one. */
function entryState(state: SettingState, key: string | undefined): SettingState {
  if (key === undefined || !isRecord(state.value)) return state;
  return {
    ...state,
    value: Object.hasOwn(state.value, key) ? state.value[key] : undefined,
  };
}
