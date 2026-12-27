import { isMarkedSecret } from '../env/secret';
import { messageOf } from '../internal/error-message';
import { valuesAsDeclared } from '../internal/typed';
import { applyChange, planChange, type SettingsPlace } from './settings-change';
import {
  bytesOf,
  journalOf,
  type Stored,
  settingsPath,
  settingValue,
  settingValues,
  storedIn,
} from './settings-file';
import type {
  DefineSettingsOptions,
  ProgramSettings,
  SettingDefinition,
  SettingRecord,
  SettingSchemas,
  SettingState,
} from './settings-types';

function stateOf(
  name: string,
  definition: SettingDefinition,
  stored: Stored,
  journal: readonly SettingRecord[],
): SettingState {
  const secret = isMarkedSecret(definition.schema);
  const last = journal.findLast((record) => record.name === name);
  const about = {
    name,
    changes: definition.changes,
    restart: definition.restart ?? false,
    secret,
    set: Object.hasOwn(stored, name),
    ...(!secret && definition.default !== undefined && { default: definition.default }),
    ...(last !== undefined && { last }),
  };
  try {
    const value = settingValue(name, definition, stored);
    return secret || value === undefined ? about : { ...about, value };
  } catch (error) {
    return { ...about, problem: messageOf(error) };
  }
}

/**
 * The settings of a program, each one described once: its schema, its default and what it changes in
 * plain words. The program reads them, a command and a window change them by the same calls, and all
 * of them live in one `settings.json` of the program's folders.
 */
export function defineSettings<const T extends SettingSchemas>(
  options: DefineSettingsOptions<T>,
): ProgramSettings<T> {
  const { folders, settings: definitions, confirm } = options;
  for (const [name, definition] of Object.entries(definitions))
    settingValue(name, definition, {});
  const path = settingsPath(folders);
  const place: SettingsPlace = {
    folders,
    definitions,
    ...(confirm && { confirm: (values) => confirm(valuesAsDeclared(values)) }),
  };
  const stored = () => storedIn(bytesOf(path), path);
  return {
    folders,
    definitions,
    read: () => valuesAsDeclared(settingValues(definitions, stored())),
    list() {
      const held = stored();
      const journal = journalOf(folders);
      return Object.entries(definitions).map(([name, definition]) =>
        stateOf(name, definition, held, journal),
      );
    },
    plan: (changes) => planChange(place, changes),
    change: (changes, note) => applyChange(place, changes, note),
  };
}
