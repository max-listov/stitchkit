/** The forms that give an option its value: `=` as text, `:=` as JSON, `@=` from a file, `:@=` as JSON from a file. */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readRegularFileSync } from '../../files/regular-file';
import { messageOf } from '../../internal/error-message';
import { safeJsonParse } from '../../internal/safe-json';
import type { CliLongOptionToken } from './args-classify';
import { appendCliOptionValue, coerceField, type FieldInfo } from './args-fields';
import { CliArgumentError } from './argument-error';

/** The largest file one option takes its value from. */
const MAX_VALUE_FILE_BYTES = 16 * 1024 * 1024;
/** Keeps a byte order mark: the value is the text of the file, all of it. */
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export interface CliAssignment {
  readonly name: string;
  readonly json: boolean;
  /** The value of the token is the path of the file that holds it. */
  readonly file: boolean;
}

/** Which of the raw values of a line are JSON, and which are paths. */
export interface CliAssignedFields {
  readonly json: Set<string>;
  /** Positions among the raw values of a field. */
  readonly files: Map<string, Set<number>>;
}

export const noCliAssignments = (): CliAssignedFields => ({
  json: new Set(),
  files: new Map(),
});

/** The marks stand in the name, so a value that begins with `@` is text. An exact declared name stays literal. */
export function cliFieldOption(
  { name, inline }: Pick<CliLongOptionToken, 'name' | 'inline'>,
  fields: ReadonlyMap<string, FieldInfo>,
): CliAssignment {
  const marks = inline && !fields.has(name) ? /:?@?$/.exec(name)?.[0] : '';
  return {
    name: marks ? name.slice(0, -marks.length) : name,
    json: marks?.startsWith(':') === true,
    file: marks?.endsWith('@') === true,
  };
}

/** Whole JSON assignments cannot accumulate or mix with repeated element flags. */
export function appendCliFieldValue(
  raw: Map<string, string[]>,
  assigned: CliAssignedFields,
  { name, json, file }: CliAssignment,
  value: string,
  info: FieldInfo | undefined,
): void {
  appendCliOptionValue(
    raw,
    name,
    value,
    json || assigned.json.has(name) ? { kind: 'other' } : info,
  );
  if (json) assigned.json.add(name);
  if (!file) return;
  const positions = assigned.files.get(name) ?? new Set();
  assigned.files.set(name, positions.add((raw.get(name)?.length ?? 1) - 1));
}

function readValueFile(label: string, path: string): string {
  if (path === '') throw new CliArgumentError(`${label}@= requires the path of a file`);
  let bytes: Uint8Array;
  try {
    // A shell leaves `~` as it is inside a word, and here it always stands inside one.
    const file = path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;
    bytes = readRegularFileSync(file, { limit: MAX_VALUE_FILE_BYTES });
  } catch (cause) {
    throw new CliArgumentError(
      `${label} takes its value from a file: ${messageOf(cause)}`,
      { cause, reason: `${label} takes its value from a file that cannot be read` },
    );
  }
  try {
    return UTF8.decode(bytes);
  } catch (cause) {
    throw new CliArgumentError(
      `${label} takes its value from a file: ${path} is not UTF-8 text`,
      { cause, reason: `${label} takes its value from a file that is not UTF-8 text` },
    );
  }
}

/** The raw values of a field, those of files read. Asked last, so a line refused for its shape opens no file. */
export function assignedValues(
  name: string,
  values: readonly string[],
  { files }: CliAssignedFields,
): string[] {
  const positions = files.get(name);
  return values.map((value, index) =>
    positions?.has(index) ? readValueFile(`--${name}`, value) : value,
  );
}

/** JSON assigns a value without scalar coercion; the command schema still validates it. */
export function coerceCliFieldValue(
  info: FieldInfo | undefined,
  name: string,
  raw: readonly string[],
  assigned: CliAssignedFields,
): unknown {
  const label = `--${name}`;
  const values = assignedValues(name, raw, assigned);
  if (assigned.json.has(name)) {
    try {
      return safeJsonParse(values[0] ?? '');
    } catch (cause) {
      throw new CliArgumentError(`${label} expects valid JSON`, { cause });
    }
  }
  try {
    return coerceField(info, values, label);
  } catch (cause) {
    // The refusal of a value quotes it, and a file is neither short nor written on the line.
    if (!(cause instanceof CliArgumentError) || !assigned.files.has(name)) throw cause;
    throw new CliArgumentError(
      `${label} expects ${info?.kind ?? 'another value'}, and the text of its file is not one`,
      { cause },
    );
  }
}
