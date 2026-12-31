/** One change of settings: what the file will hold, whether that is right, and the write that can be taken back. */
import { rmSync, statSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { isMarkedSecret } from '../env/secret';
import { parseJsonBytes } from '../files/regular-file';
import { writeFileAtomic } from '../internal/atomic-file';
import { messageOf } from '../internal/error-message';
import { setOwnMember } from '../internal/own-member';
import { isRecord } from '../internal/typed';
import { withExclusiveLock } from '../internal/with-exclusive-lock';
import { canonicalJson } from '../primitives/canonical-json';
import { makeProgramFolder } from './folders';
import {
  bytesOf,
  type Definitions,
  journalOf,
  journalPath,
  type SettingsFile,
  type Stored,
  settingsPath,
  settingValue,
  settingValues,
  storedIn,
} from './settings-file';
import {
  type SettingAssignment,
  type SettingChanged,
  type SettingDefinition,
  type SettingNote,
  type SettingRecord,
  SettingsError,
  type SettingsOutcome,
} from './settings-types';

const MAX_JOURNAL = 500;

export interface SettingsPlace extends SettingsFile {
  readonly definitions: Definitions;
  confirm?(
    values: Record<string, unknown>,
  ): string | undefined | Promise<string | undefined>;
}

const same = (a: unknown, b: unknown) =>
  canonicalJson({ value: a }) === canonicalJson({ value: b });

function without(members: Stored, name: string): Stored {
  return Object.fromEntries(Object.entries(members).filter(([key]) => key !== name));
}

function withMember(members: Stored, name: string, value: unknown): Stored {
  const next = { ...members };
  setOwnMember(next, name, value);
  return next;
}

function definitionOf(definitions: Definitions, name: string): SettingDefinition {
  const definition = Object.hasOwn(definitions, name) ? definitions[name] : undefined;
  if (definition !== undefined) return definition;
  throw new SettingsError(
    'UNKNOWN_SETTING',
    `there is no setting ${JSON.stringify(name)}`,
  );
}

/** What the file holds after one assignment. */
function assigned(
  definitions: Definitions,
  stored: Stored,
  change: SettingAssignment,
): Stored {
  const { name, key, reset } = change;
  const definition = definitionOf(definitions, name);
  if (!reset && change.value === undefined)
    throw new SettingsError('REFUSED', `${name} was given no value`);
  if (key === undefined)
    return reset ? without(stored, name) : withMember(stored, name, change.value);
  const held = Object.hasOwn(stored, name) ? stored[name] : (definition.default ?? {});
  if (!isRecord(held))
    throw new SettingsError('REFUSED', `${name} has no entries: it is one value`);
  return withMember(
    stored,
    name,
    reset ? without(held, key) : withMember(held, key, change.value),
  );
}

/** The JSON that will be read back, so what cannot be written is refused before it is. */
function asWritten(stored: Stored): { bytes: string; stored: Stored } {
  const bytes = `${JSON.stringify(stored, null, 2)}\n`;
  try {
    const value = parseJsonBytes(Buffer.from(bytes));
    if (isRecord(value)) return { bytes, stored: value };
  } catch (error) {
    throw new SettingsError('REFUSED', messageOf(error));
  }
  throw new SettingsError('REFUSED', 'the settings are not an object');
}

/** The value of a setting before a change; one that could not be read is what is being repaired. */
function valueBefore(
  name: string,
  definition: SettingDefinition,
  stored: Stored,
): unknown {
  try {
    return settingValue(name, definition, stored);
  } catch {
    return undefined;
  }
}

function acceptedValue(
  name: string,
  definition: SettingDefinition,
  next: Stored,
): unknown {
  try {
    return settingValue(name, definition, next);
  } catch (error) {
    throw new SettingsError('REFUSED', messageOf(error));
  }
}

/** Whether the program has more rights after the change than it had. */
function opensMore(
  name: string,
  definition: SettingDefinition,
  before: Stored,
  next: Stored,
): boolean {
  if (definition.opens === undefined) return false;
  let held: unknown;
  try {
    held = settingValue(name, definition, before);
  } catch {
    // Nobody knows what the program had, so the person is asked rather than not.
    return true;
  }
  return definition.opens(held, settingValue(name, definition, next));
}

const entryOf = (value: unknown, key: string | undefined) =>
  key === undefined ? value : isRecord(value) ? value[key] : undefined;

interface Planned extends SettingsOutcome {
  readonly bytes: string;
  readonly stored: Stored;
}

async function planned(
  { definitions }: SettingsPlace,
  before: Stored,
  changes: readonly SettingAssignment[],
): Promise<Planned> {
  const next = asWritten(
    changes.reduce((stored, change) => assigned(definitions, stored, change), before),
  );
  const values = settingValues(definitions, next.stored);
  const warnings: string[] = [];
  const opening = new Set<string>();
  const effective = changes.filter(
    ({ name }) =>
      Object.hasOwn(before, name) !== Object.hasOwn(next.stored, name) ||
      !same(before[name], next.stored[name]),
  );
  for (const name of new Set(effective.map((change) => change.name))) {
    const definition = definitionOf(definitions, name);
    const value = acceptedValue(name, definition, next.stored);
    if (opensMore(name, definition, before, next.stored)) opening.add(name);
    const verdict = await definition.check?.(value, values);
    if (verdict === undefined) continue;
    if ('refuse' in verdict)
      throw new SettingsError('REFUSED', `${name}: ${verdict.refuse}`);
    warnings.push(`${name}: ${verdict.warn}`);
  }
  const changed = effective.map(({ name, key }): SettingChanged => {
    const definition = definitionOf(definitions, name);
    return {
      name,
      ...(key !== undefined && { key }),
      ...(isMarkedSecret(definition.schema)
        ? { secret: true }
        : {
            from: entryOf(valueBefore(name, definition, before), key),
            to: entryOf(settingValue(name, definition, next.stored), key),
          }),
      ...(definition.restart && { restart: true }),
      ...(opening.has(name) && { opens: true }),
    };
  });
  return { ...next, changed, warnings };
}

const outcomeOf = ({ changed, warnings }: Planned): SettingsOutcome => ({
  changed,
  warnings,
});

export async function planChange(
  place: SettingsPlace,
  changes: readonly SettingAssignment[],
): Promise<SettingsOutcome> {
  const path = settingsPath(place);
  return outcomeOf(await planned(place, storedIn(bytesOf(path), path), changes));
}

function thisAccount(): string {
  const { SUDO_USER } = process.env;
  const { username } = userInfo();
  return SUDO_USER && SUDO_USER !== username ? `${username} (${SUDO_USER})` : username;
}

/** Whether the file holds the new values now, and whether the running program has them. */
async function assertWritten(place: SettingsPlace, plan: Planned): Promise<void> {
  const { definitions, confirm } = place;
  const path = settingsPath(place);
  const now = storedIn(bytesOf(path), path);
  for (const { name } of plan.changed)
    if (!same(now[name], plan.stored[name]))
      throw new Error(`${path} does not hold the new value of ${name}`);
  const reason = await confirm?.(settingValues(definitions, now));
  if (reason !== undefined) throw new Error(reason);
}

/**
 * Who can read the files: everybody for a machine without secrets, this account otherwise. A file that
 * is there and closed to somebody stays closed: what else it holds is not known here.
 */
function modeOf(place: SettingsPlace): number {
  const { folders, definitions } = place;
  const secret = Object.values(definitions).some(({ schema }) => isMarkedSecret(schema));
  const mode = folders.kind === 'machine' && !secret ? 0o644 : 0o600;
  const held = statSync(settingsPath(place), { throwIfNoEntry: false });
  return held === undefined ? mode : (held.mode & mode) | 0o600;
}

/** One writer of the file at a time, whatever it writes. */
function alone<T>(place: SettingsPlace, work: () => Promise<T>): Promise<T> {
  const { folders } = place;
  makeProgramFolder(folders, folders.config);
  makeProgramFolder(folders, folders.state);
  return withExclusiveLock(join(folders.state, 'settings.lock'), work);
}

export async function applyOthers(
  place: SettingsPlace,
  edit: (others: Stored) => Stored | Promise<Stored>,
): Promise<void> {
  const { definitions } = place;
  const isSetting = (name: string) => Object.hasOwn(definitions, name);
  await alone(place, async () => {
    const path = settingsPath(place);
    const before = storedIn(bytesOf(path), path);
    const held = Object.entries(before);
    const others = Object.fromEntries(held.filter(([name]) => !isSetting(name)));
    const next = await edit(structuredClone(others));
    const setting = Object.keys(next).find(isSetting);
    if (setting !== undefined)
      throw new SettingsError(
        'REFUSED',
        `${setting} is a setting: change it with change()`,
      );
    // What stays keeps its place in the file, so a person sees the change and nothing else.
    const stay = held.filter(([name]) => isSetting(name) || Object.hasOwn(next, name));
    const written = asWritten({ ...Object.fromEntries(stay), ...next });
    if (same(before, written.stored)) return;
    await writeFileAtomic(path, written.bytes, { mode: modeOf(place) });
  });
}

export async function applyChange(
  place: SettingsPlace,
  changes: readonly SettingAssignment[],
  note: SettingNote,
): Promise<SettingsOutcome> {
  const { folders } = place;
  const why = note.why.trim();
  if (why === '') throw new SettingsError('REFUSED', 'say why the setting is changed');
  const path = settingsPath(place);
  return alone(place, async () => {
    const before = bytesOf(path);
    const plan = await planned(place, storedIn(before, path), changes);
    if (plan.changed.length === 0) return outcomeOf(plan);
    const opening = plan.changed.find((change) => change.opens);
    if (note.mayOpen === false && opening !== undefined)
      throw new SettingsError(
        'OPENS_MORE',
        `${opening.name} would give more rights than now: ask the person first`,
      );
    const mode = modeOf(place);
    try {
      await writeFileAtomic(path, plan.bytes, { mode });
      await assertWritten(place, plan);
      const about = { at: new Date().toISOString(), by: note.by ?? thisAccount(), why };
      const lines: SettingRecord[] = plan.changed.map((change) => ({
        ...change,
        ...about,
      }));
      const journal = [...journalOf(folders), ...lines].slice(-MAX_JOURNAL);
      await writeFileAtomic(journalPath(folders), `${JSON.stringify(journal)}\n`, {
        mode,
      });
    } catch (error) {
      if (before === undefined) rmSync(path, { force: true });
      else await writeFileAtomic(path, before, { mode });
      throw new SettingsError('NOT_WRITTEN', `nothing was changed: ${messageOf(error)}`, {
        cause: error,
      });
    }
    return outcomeOf(plan);
  });
}
