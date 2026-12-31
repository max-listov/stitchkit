/**
 * The fields a person describes at the top of a file, and what of them a page shows.
 *
 * The description says how to read what is kept and never changes it. Every fault is told at once, each
 * by its place, and what is right beside it is still read.
 */
import { isRecord } from '../internal/typed';
import { type FieldProblem, type FieldProblemCode, levelOf } from './problems';
import { TONES, type Tone, VALUE_TYPES, type ValueType } from './values';
import { nearWord, sameWord } from './words';

/** One word of a choice. */
export interface FieldOption {
  word: string;
  /** `quiet` for a tone this version does not know. */
  tone?: Tone;
}

/** One field as a person described it. */
export interface Field {
  name: string;
  /** Absent for one this version does not know: its values are then read as what they say they are. */
  type?: ValueType;
  /** What the values lie under, as it is written; empty when only the name says it. */
  keys: string[];
  /** Every word the field reads by, the keys first and the name last. A word of another field is not here. */
  words: string[];
  /** Units that are one here: the first is shown. For money it is what each price is for. */
  units: string[];
  /** Whether the work was made of it; absent when the file does not say. */
  from?: boolean;
  options: FieldOption[];
}

/** What of the fields is shown where, by their names. A list that is absent was not asked for. */
export interface FieldView {
  card?: string[];
  sum?: string[];
  group?: string[];
  order?: string;
  steps?: string[];
}

/** The part of the header of a file that `readFields` reads. */
export interface FieldsHeader {
  readonly fields?: unknown;
  readonly view?: unknown;
}

const FIELD_KEYS = ['name', 'type', 'unit', 'key', 'from', 'options'];
const KEY_WORDS = {
  kind: 'type',
  label: 'name',
  title: 'name',
  values: 'options',
  keys: 'key',
  units: 'unit',
};
const TYPE_WORDS: Readonly<Record<string, ValueType>> = {
  ...{ link: 'text', url: 'text', string: 'text', markdown: 'text' },
  ...{
    select: 'choice',
    status: 'choice',
    checkbox: 'choice',
    boolean: 'choice',
    enum: 'choice',
  },
  ...{
    image: 'file',
    picture: 'file',
    photo: 'file',
    video: 'file',
    audio: 'file',
    media: 'file',
  },
  ...{ integer: 'number', int: 'number', float: 'number', decimal: 'number' },
  ...{ price: 'money', currency: 'money', amount: 'money' },
  ...{ datetime: 'date', time: 'date', day: 'date' },
  ...{ reference: 'relation', ref: 'relation' },
};
/** The types each place can use, and how many fields it takes. */
const PLACES = {
  card: { types: VALUE_TYPES, most: Number.POSITIVE_INFINITY },
  sum: { types: ['number', 'money'], most: Number.POSITIVE_INFINITY },
  group: {
    types: ['text', 'number', 'money', 'date', 'choice', 'relation'],
    most: Number.POSITIVE_INFINITY,
  },
  order: { types: ['date', 'number'], most: 1 },
  steps: { types: ['choice'], most: 2 },
} as const satisfies Record<
  string,
  { readonly types: readonly ValueType[]; readonly most: number }
>;
const PLACE_NAMES = ['card', 'sum', 'group', 'order', 'steps'] as const;

type Path = FieldProblem['path'];
type Report = (code: FieldProblemCode, path: Path, args: FieldProblem['args']) => void;

/** `null`, an empty text and a key without a value are nothing said. */
const isSaid = (value: unknown): boolean =>
  value !== undefined &&
  value !== null &&
  !(typeof value === 'string' && value.trim() === '');

/** A map of YAML as a parser gives it, an object or a `Map`, as an object. */
const asRecord = (value: unknown): unknown =>
  value instanceof Map ? Object.fromEntries(value) : value;

/** One word or a list of them, each with its place. */
function wordsAt(
  value: unknown,
  path: Path,
  report: (path: Path, expected: 'text' | 'list') => void,
): { word: string; path: Path }[] {
  if (!isSaid(value)) return [];
  if (typeof value === 'string') return [{ word: value.trim(), path }];
  if (!Array.isArray(value)) {
    report(path, 'list');
    return [];
  }
  return value.flatMap((one: unknown, index) => {
    const at = [...path, index];
    if (!isSaid(one)) return [];
    if (typeof one === 'string') return [{ word: one.trim(), path: at }];
    report(at, 'text');
    return [];
  });
}

/** `[a, b]`, `{ a: ready }` and `[a: ready]` say the same. */
function readOptions(
  value: unknown,
  path: Path,
  name: string,
  report: Report,
): FieldOption[] {
  if (!isSaid(value)) return [];
  if (!Array.isArray(value) && !isRecord(asRecord(value))) {
    report('options-not-list', path, {
      name,
      ...(typeof value === 'string' && { word: value }),
    });
    return [];
  }
  // An object puts words that are numbers first; a `Map` keeps the order of the author.
  const pairs = (given: object, at: Path) =>
    (given instanceof Map ? [...given] : Object.entries(given)).map(
      ([key, tone]: [unknown, unknown]) => {
        const word = String(key);
        return { word: word.trim(), tone, at: [...at, word] };
      },
    );
  const given: { word: string; tone?: unknown; at: Path }[] = Array.isArray(value)
    ? value.flatMap((one: unknown, index) => {
        const at = [...path, index];
        if (typeof one === 'string') return isSaid(one) ? [{ word: one.trim(), at }] : [];
        if (one instanceof Map || isRecord(one)) return pairs(one, at);
        report('wrong-form', at, { name, expected: 'text' });
        return [];
      })
    : pairs(Object(value), path);
  const options: FieldOption[] = [];
  for (const { word, tone, at } of given) {
    if (options.some((option) => sameWord(option.word, word))) {
      report('option-repeated', at, { name, word });
      continue;
    }
    if (!isSaid(tone)) {
      options.push({ word });
      continue;
    }
    const known = TONES.find((one) => one === tone);
    if (known === undefined) {
      const said = typeof tone === 'string' ? tone : undefined;
      const near = said && nearWord(said, TONES);
      report('tone-unknown', at, {
        name,
        ...(said && { word: said }),
        known: [...TONES],
        ...(near && { near }),
      });
    }
    options.push({ word, tone: known ?? 'quiet' });
  }
  return options;
}

interface Described {
  readonly field: Field;
  readonly index: number;
  readonly keys: readonly { word: string; path: Path }[];
}

function readField(told: unknown, index: number, report: Report): Described | undefined {
  const path: Path = ['fields', index];
  const given = asRecord(told);
  if (!isRecord(given)) {
    report('wrong-form', path, { expected: 'map' });
    return undefined;
  }
  const [word = '', ...others] = Object.keys(given);
  if (word !== '' && others.length === 0 && !nearWord(word, FIELD_KEYS, KEY_WORDS)) {
    // `- Price: money` is a field written in short, and one fault.
    const near = VALUE_TYPES.find((type) => type === given[word]);
    report('name-missing', path, { word, ...(near && { near }) });
    return undefined;
  }
  const name = typeof given.name === 'string' ? given.name.trim() : '';
  const named = name === '' ? {} : { name };
  const wrong = (at: Path, expected: NonNullable<FieldProblem['args']['expected']>) =>
    report('wrong-form', at, { ...named, expected });
  for (const key of Object.keys(given))
    if (!FIELD_KEYS.includes(key)) {
      const near = nearWord(key, FIELD_KEYS, KEY_WORDS);
      report('key-unknown', [...path, key], {
        ...named,
        word: key,
        known: FIELD_KEYS,
        ...(near && { near }),
      });
    }
  if (name === '') {
    if (isSaid(given.name)) wrong([...path, 'name'], 'text');
    else report('name-missing', path, {});
  }
  const type = readType(given.type, path, named, report);
  const keys = wordsAt(given.key, [...path, 'key'], wrong);
  const units = wordsAt(given.unit, [...path, 'unit'], wrong).map(({ word }) => word);
  const options = readOptions(given.options, [...path, 'options'], name, report);
  const isList = !isSaid(given.options) || typeof given.options === 'object';
  if (type === 'choice' && isList && options.length === 0)
    report('options-missing', path, named);
  const from =
    given.from === true || given.from === 'true'
      ? true
      : given.from === false || given.from === 'false'
        ? false
        : undefined;
  if (from === undefined && isSaid(given.from)) wrong([...path, 'from'], 'flag');
  if (name === '') return undefined;
  return {
    index,
    keys,
    field: {
      name,
      ...(type && { type }),
      keys: [],
      words: [],
      units,
      ...(from !== undefined && { from }),
      options,
    },
  };
}

function readType(
  given: unknown,
  path: Path,
  named: { name?: string },
  report: Report,
): ValueType | undefined {
  if (!isSaid(given)) {
    report('type-missing', path, { ...named, known: [...VALUE_TYPES] });
    return undefined;
  }
  if (typeof given !== 'string') {
    report('wrong-form', [...path, 'type'], { ...named, expected: 'text' });
    return undefined;
  }
  const type = VALUE_TYPES.find((one) => one === given.trim());
  if (type !== undefined) return type;
  const near = nearWord(given, VALUE_TYPES, TYPE_WORDS);
  report('type-unknown', [...path, 'type'], {
    ...named,
    word: given,
    known: [...VALUE_TYPES],
    ...(near && { near }),
  });
  return undefined;
}

/** Gives every word to one field. A key is stronger than a name: values lie under it already. */
function shareWords(described: readonly Described[], report: Report): void {
  const owners: { word: string; field: Field }[] = [];
  const take = (field: Field, word: string, path: Path): boolean => {
    const owner = owners.find((one) => sameWord(one.word, word));
    if (owner !== undefined && owner.field !== field) {
      report('word-taken', path, { name: field.name, word, other: owner.field.name });
      return false;
    }
    if (owner !== undefined) return false;
    owners.push({ word, field });
    field.words.push(word);
    return true;
  };
  for (const { field, keys } of described)
    for (const { word, path } of keys) if (take(field, word, path)) field.keys.push(word);
  for (const { field, index } of described)
    take(field, field.name, ['fields', index, 'name']);
}

function readView(told: unknown, fields: readonly Field[], report: Report): FieldView {
  const given = asRecord(told);
  if (!isSaid(given)) return {};
  if (!isRecord(given)) {
    report('wrong-form', ['view'], { expected: 'map' });
    return {};
  }
  for (const place of Object.keys(given))
    if (!PLACE_NAMES.some((one) => one === place)) {
      const near = nearWord(place, PLACE_NAMES);
      report('place-unknown', ['view', place], {
        word: place,
        known: [...PLACE_NAMES],
        ...(near && { near }),
      });
    }
  const at = (place: (typeof PLACE_NAMES)[number]): string[] | undefined => {
    if (!isSaid(given[place])) return undefined;
    const path = ['view', place];
    const { types, most } = PLACES[place];
    const asked = wordsAt(given[place], path, (where, expected) =>
      report('wrong-form', where, { place, expected }),
    );
    if (asked.length > most)
      report('wrong-form', path, { place, expected: most === 1 ? 'one' : 'two' });
    const found = asked.slice(0, most).flatMap(({ word, path: where }) => {
      const field = fields.find(({ words }) => words.some((one) => sameWord(one, word)));
      if (field === undefined) {
        const known = fields.map(({ name }) => name);
        const near = nearWord(word, known);
        report('field-unknown', where, { place, word, known, ...(near && { near }) });
        return [];
      }
      const { name, type, units } = field;
      if (type !== undefined && !types.some((one) => one === type)) {
        report('type-unfit', where, { place, name, word: type, known: [...types] });
        return [];
      }
      if (place === 'sum' && type === 'money' && units.length > 0) {
        report('sum-per-unit', where, {
          place,
          name,
          ...(units[0] && { word: units[0] }),
        });
        return [];
      }
      return [name];
    });
    return [...new Set(found)];
  };
  const [card, sum, group, order, steps] = PLACE_NAMES.map(at);
  return {
    ...(card && { card }),
    ...(sum && { sum }),
    ...(group && { group }),
    ...(order?.[0] !== undefined && { order: order[0] }),
    ...(steps && { steps }),
  };
}

/**
 * Reads `fields` and `view` of a header. Give them as they are written: parsed so that every word stays
 * a text (the `failsafe` schema of YAML), or `012` and `yes` are no longer the words of their author. A map
 * may be a `Map`, which keeps the order of `options` whose words are numbers.
 */
export function readFields(header: FieldsHeader): {
  fields: Field[];
  view: FieldView;
  problems: FieldProblem[];
} {
  const problems: FieldProblem[] = [];
  const report: Report = (code, path, args) => {
    problems.push({ level: levelOf(code), code, path, args });
  };
  const list = isSaid(header.fields) ? header.fields : [];
  if (!Array.isArray(list)) report('wrong-form', ['fields'], { expected: 'list' });
  const described = (Array.isArray(list) ? list : []).flatMap(
    (given: unknown, index) => readField(given, index, report) ?? [],
  );
  shareWords(described, report);
  const fields = described.map(({ field }) => field);
  return { fields, view: readView(header.view, fields, report), problems };
}
