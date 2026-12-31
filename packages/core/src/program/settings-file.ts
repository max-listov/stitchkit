/** The file of the settings and the journal beside the state: what is read, and how one value is taken from it. */
import { join } from 'node:path';
import { z } from 'zod';
import { isMarkedSecret, showAs } from '../env/secret';
import { parseJsonBytes, readRegularFileSync } from '../files/regular-file';
import { errnoOf } from '../internal/errno';
import { messageOf } from '../internal/error-message';
import { SECRET_MASK } from '../internal/secret-shapes';
import { isRecord } from '../internal/typed';
import { formatZodError } from '../internal/zod-issues';
import type { ProgramFolders } from './folders';
import {
  type SettingDefinition,
  type SettingRecord,
  SettingsError,
} from './settings-types';

const MAX_SETTINGS_BYTES = 4 * 1024 * 1024;

export type Definitions = Readonly<Record<string, SettingDefinition>>;
export type Stored = Readonly<Record<string, unknown>>;

/** Which file: one name inside the `config` folder. */
export interface SettingsFile {
  readonly folders: ProgramFolders;
  readonly file: string;
}

export const settingsPath = ({ folders, file }: SettingsFile) =>
  join(folders.config, file);

/** A name that leads out of the folder would put the settings where nobody looks for them. */
export function settingsFileName(name: string): string {
  if (name !== '' && name !== '.' && name !== '..' && !/[/\\\0]/.test(name)) return name;
  throw new TypeError(
    `[stitchkit] the file of the settings is a name inside the config folder, got ${JSON.stringify(name)}`,
  );
}

export const journalPath = (folders: ProgramFolders) =>
  join(folders.state, 'settings-journal.json');

/** `undefined` when there is no file. One that may not be read is refused: its values are not the defaults. */
export function bytesOf(path: string): Uint8Array | undefined {
  try {
    return readRegularFileSync(path, { limit: MAX_SETTINGS_BYTES });
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return undefined;
    throw new SettingsError(
      'BROKEN_FILE',
      `${path} cannot be read: ${messageOf(error)}`,
      {
        cause: error,
      },
    );
  }
}

/** What the file holds, also the names this version does not know: another version may. */
export function storedIn(bytes: Uint8Array | undefined, path: string): Stored {
  if (bytes === undefined) return {};
  let value: unknown;
  try {
    value = parseJsonBytes(bytes);
  } catch {
    // The reason of a JSON parser quotes the text, and the text may hold a secret.
    throw new SettingsError('BROKEN_FILE', `${path} is not JSON`);
  }
  if (isRecord(value)) return value;
  throw new SettingsError('BROKEN_FILE', `${path} has to hold a JSON object`);
}

const RecordSchema: z.ZodType<SettingRecord> = z.looseObject({
  name: z.string(),
  at: z.string(),
  by: z.string(),
  why: z.string(),
  key: z.string().optional(),
  secret: z.literal(true).optional(),
  restart: z.literal(true).optional(),
  opens: z.literal(true).optional(),
});

/** The journal, oldest first. It explains and decides nothing, so a broken one is an empty one. */
export function journalOf(folders: ProgramFolders): SettingRecord[] {
  try {
    const bytes = bytesOf(journalPath(folders));
    return bytes === undefined ? [] : z.array(RecordSchema).parse(parseJsonBytes(bytes));
  } catch {
    return [];
  }
}

/** The value of one setting, by the one way the program, the command and the check after a write use. */
export function settingValue(
  name: string,
  definition: SettingDefinition,
  stored: Stored,
): unknown {
  const raw = Object.hasOwn(stored, name) ? stored[name] : definition.default;
  const parsed = definition.schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  // A message of a schema may quote the value.
  const why = isMarkedSecret(definition.schema)
    ? `${name}: its schema refuses the value`
    : formatZodError(
        // The path starts at the name of the setting, as the person writes it.
        new z.ZodError(
          parsed.error.issues.map((issue) => ({ ...issue, path: [name, ...issue.path] })),
        ),
      );
  throw new SettingsError('BAD_VALUE', why);
}

/** All the values, each one read when it is asked for, with the secrets hidden from a log. */
export function settingValues(
  definitions: Definitions,
  stored: Stored,
): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const [name, definition] of Object.entries(definitions))
    Object.defineProperty(values, name, {
      enumerable: true,
      get: () => settingValue(name, definition, stored),
    });
  showAs(values, () =>
    Object.fromEntries(
      Object.entries(definitions).map(([name, definition]) => [
        name,
        shownValue(name, definition, stored),
      ]),
    ),
  );
  return Object.freeze(values);
}

function shownValue(
  name: string,
  definition: SettingDefinition,
  stored: Stored,
): unknown {
  if (isMarkedSecret(definition.schema)) return SECRET_MASK;
  try {
    return settingValue(name, definition, stored);
  } catch (error) {
    return `[${messageOf(error)}]`;
  }
}
