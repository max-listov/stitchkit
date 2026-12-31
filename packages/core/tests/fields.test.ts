/** Values with a type, and the fields a person describes for them. */
import { describe, expect, test } from 'bun:test';
import {
  addDecimal,
  FIELD_PROBLEM_CODES,
  FILE_LOOKS,
  type Field,
  type FieldProblemCode,
  type FieldsHeader,
  fileLook,
  readAs,
  readFields,
  readValue,
  sameWord,
  TONES,
  VALUE_TYPES,
  type Value,
  ValueSchema,
  wordKey,
} from '../src/entrypoints/fields';

const isStrict = (value: unknown) => ValueSchema.safeParse(value).success;

/** One of every type. */
const EACH: readonly Value[] = [
  { type: 'text', value: 'PETG', brand: 'acme', cut: true },
  { type: 'number', value: -0.2, unit: 'mm' },
  { type: 'money', value: { amount: '0.0675', currency: 'USD' }, unit: 'min' },
  { type: 'date', value: '2026-12-31' },
  { type: 'choice', value: 'no', tone: 'out' },
  { type: 'file', value: [{ path: '/a/out.stl', sha256: 'ab', place: 't=42' }] },
  { type: 'relation', value: ['q7b2t5ex'] },
];

describe('a value', () => {
  test('of every type is read as it is written', () => {
    expect(EACH.map(({ type }) => type)).toEqual([...VALUE_TYPES]);
    for (const value of EACH) {
      const named: Value = {
        ...value,
        name: { en: 'It', ru: 'It' },
        from: true,
        text: 'it',
      };
      expect(ValueSchema.parse(named)).toEqual(named);
      expect(readValue(named)).toEqual(named);
    }
  });

  test.each<[string, unknown]>([
    ['nothing said', { type: 'text', value: '' }],
    ['no value', { type: 'number', value: null }],
    ['an empty list', { type: 'file', value: [] }],
    ['a file without a place', { type: 'file', value: [{ mediaType: 'image/png' }] }],
    [
      'an amount that is a number',
      { type: 'money', value: { amount: 1.4, currency: 'USD' } },
    ],
    ['a moment without its offset', { type: 'date', value: '2026-12-31T16:10:00' }],
    ['a day that is none', { type: 'date', value: '2026-02-30' }],
    ['no object', 'PETG'],
    ['a type without words', { type: 'pose', value: { x: 1 } }],
    ['a list', [{ type: 'text', value: 'a' }]],
  ])('is not taken: %s', (_, value) => {
    expect(isStrict(value)).toBe(false);
    expect(readValue(value)).toBeUndefined();
  });

  test('from elsewhere loses what does not hold and keeps the rest', () => {
    const told = {
      type: 'file',
      name: { ru: 'no English' },
      from: 'yes',
      later: 1,
      value: [{ path: '/a.png', width: -1 }, { bytes: 3 }, 'x'],
    };
    expect(isStrict(told)).toBe(false);
    expect(readValue(told)).toEqual({ type: 'file', value: [{ path: '/a.png' }] });
    // A tone of a newer version is no tone of this one, and is still a mark.
    expect(readValue({ type: 'choice', value: 'a', tone: 'loud' })).toEqual({
      type: 'choice',
      value: 'a',
      tone: 'quiet',
    });
    expect(
      readValue({ type: 'money', value: { amount: '1.40', currency: 'USD' } }),
    ).toEqual({ type: 'money', value: { amount: '1.4', currency: 'USD' } });
  });

  test('of a type nobody knows is its words', () => {
    const text = { en: 'x 1, y 4', de: 'x 1; y 4' };
    expect(readValue({ type: 'pose', value: { x: 1, y: 4 }, text, from: true })).toEqual({
      type: 'text',
      value: 'x 1, y 4',
      text,
      from: true,
    });
  });
});

test('a sum is exact, and a number is taken by its shortest writing', () => {
  expect(addDecimal('0.1', 0.2)).toBe('0.3');
  expect(addDecimal('31.21', '-31.210')).toBe('0');
  expect(addDecimal(1e-7, 1e21)).toBe('1000000000000000000000.0000001');
  expect(() => addDecimal('1,5', '1')).toThrow('invalid decimal');
});

test('two words are one by case, spaces and how a letter is composed', () => {
  expect(sameWord(' PETG  black', 'petg Black ')).toBe(true);
  expect(sameWord('Cafe\u0301', 'caf\u00e9')).toBe(true);
  expect(wordKey('CAFE\u0301')).toBe(wordKey('caf\u00e9'));
  expect(sameWord('mm', 'm m')).toBe(false);
});

test('a file is laid out by its media type, then by its name', () => {
  expect(fileLook({ path: '/a/out.PNG' })).toBe('picture');
  expect(fileLook({ url: 'https://a.example/v.mp4?sign=a.png#t=1' })).toBe('film');
  expect(fileLook({ path: '/a/out.bin', mediaType: 'audio/wav' })).toBe('sound');
  expect(fileLook({ path: '/a/b.pdf', mediaType: 'application/octet-stream' })).toBe(
    'pages',
  );
  expect(fileLook({ mediaType: 'text/plain; charset=utf-8' })).toBe('text');
  for (const path of ['/a/part.stl', '/a.png/part', '/a/png', 'https://a.example'])
    expect(fileLook({ path })).toBe('other');
  const all = Object.values(FILE_LOOKS).flatMap(({ extensions }): string[] => [
    ...extensions,
  ]);
  expect(new Set(all).size).toBe(all.length);
});

const FIELDS = [
  { name: 'Shot', type: 'file', key: ['image', 'video'] },
  { name: 'Made of', type: 'file', from: 'true' },
  { name: 'Tolerance', type: 'number', unit: ['mm', 'millimetre'] },
  { name: 'Verdict', type: 'choice', options: [{ yes: 'ready' }, { no: 'out' }] },
  { name: 'Price', type: 'money', key: 'price', from: 'false' },
  { name: 'Rate', type: 'money', unit: 'min' },
  { name: 'Day', type: 'date' },
];
const codes = (header: FieldsHeader) =>
  readFields(header).problems.map(({ code, path }) => [code, path.join('.')]);

describe('the fields of a file', () => {
  test('are read with what they lie under and where they are shown', () => {
    const { fields, view, problems } = readFields({
      fields: FIELDS,
      view: {
        card: ['shot', 'VIDEO', 'Price'],
        sum: 'Price',
        group: ['Verdict', 'Day'],
        order: 'Day',
        steps: ['Verdict'],
      },
    });
    expect(problems).toEqual([]);
    expect(fields.slice(0, 5)).toEqual([
      {
        ...{ name: 'Shot', type: 'file', units: [], options: [] },
        ...{ keys: ['image', 'video'], words: ['image', 'video', 'Shot'] },
      },
      {
        ...{ name: 'Made of', type: 'file', from: true, units: [], options: [] },
        ...{ keys: [], words: ['Made of'] },
      },
      {
        ...{
          name: 'Tolerance',
          type: 'number',
          units: ['mm', 'millimetre'],
          options: [],
        },
        ...{ keys: [], words: ['Tolerance'] },
      },
      {
        ...{ name: 'Verdict', type: 'choice', units: [], keys: [], words: ['Verdict'] },
        options: [
          { word: 'yes', tone: 'ready' },
          { word: 'no', tone: 'out' },
        ],
      },
      {
        ...{ name: 'Price', type: 'money', from: false, units: [], options: [] },
        ...{ keys: ['price'], words: ['price'] },
      },
    ]);
    // A key and a name of one field are one field.
    expect(view).toEqual({
      card: ['Shot', 'Price'],
      sum: ['Price'],
      group: ['Verdict', 'Day'],
      order: 'Day',
      steps: ['Verdict'],
    });
  });

  test('nothing described and nothing said are no fault', () => {
    expect(readFields({})).toEqual({ fields: [], view: {}, problems: [] });
    expect(readFields({ fields: '', view: null }).problems).toEqual([]);
    expect(
      codes({
        fields: [{ name: 'A', type: 'text', unit: '', key: null, from: '' }],
        view: { sum: '' },
      }),
    ).toEqual([]);
  });

  test('the three writings of a choice say the same', () => {
    const options = (given: unknown) =>
      readFields({ fields: [{ name: 'A', type: 'choice', options: given }] });
    const paired = options({ yes: 'ready', no: 'out' });
    expect(paired.problems).toEqual([]);
    expect(options([{ yes: 'ready' }, { no: 'out' }])).toEqual(paired);
    expect(options(['yes', { no: 'out' }]).fields[0]?.options).toEqual([
      { word: 'yes' },
      { word: 'no', tone: 'out' },
    ]);
  });

  test('a map may be a Map, and numbers keep the order of their author', () => {
    const options = new Map([
      ['2', 'ready'],
      ['1', 'out'],
    ]);
    const field = new Map<string, unknown>([
      ['name', 'Mark'],
      ['type', 'choice'],
      ['options', options],
    ]);
    const header = { fields: [field], view: new Map([['card', 'Mark']]) };
    const { fields, view, problems } = readFields(header);
    expect(problems).toEqual([]);
    expect(view).toEqual({ card: ['Mark'] });
    expect(fields[0]?.options).toEqual([
      { word: '2', tone: 'ready' },
      { word: '1', tone: 'out' },
    ]);
  });

  test('a field in short is one fault, with its name and its type', () => {
    const { fields, problems } = readFields({
      fields: [{ Price: 'money' }, { Size: 'big' }],
    });
    expect(fields).toEqual([]);
    expect(problems).toEqual([
      {
        ...{ level: 'error', code: 'name-missing', path: ['fields', 0] },
        args: { word: 'Price', near: 'money' },
      },
      {
        level: 'error',
        code: 'name-missing',
        path: ['fields', 1],
        args: { word: 'Size' },
      },
    ]);
  });

  test('a word belongs to one field, and a key is stronger than a name', () => {
    const { fields, problems } = readFields({
      fields: [
        { name: 'cost', type: 'money' },
        { name: 'Paid', type: 'money', key: ['Cost', 'paid'] },
        { name: 'Sum', type: 'money', key: 'PAID' },
      ],
      view: { sum: ['cost'] },
    });
    expect(problems).toEqual([
      {
        ...{ level: 'error', code: 'word-taken', path: ['fields', 2, 'key'] },
        args: { name: 'Sum', word: 'PAID', other: 'Paid' },
      },
      {
        ...{ level: 'error', code: 'word-taken', path: ['fields', 0, 'name'] },
        args: { name: 'cost', word: 'cost', other: 'Paid' },
      },
    ]);
    expect(fields.map(({ words }) => words)).toEqual([[], ['Cost', 'paid'], ['Sum']]);
  });

  test('every fault is told at once, by its place, with what was meant', () => {
    const wrong: [FieldProblemCode, FieldsHeader, string, object?][] = [
      ['wrong-form', { fields: 'Price' }, 'fields', { expected: 'list' }],
      ['wrong-form', { fields: ['Price'] }, 'fields.0', { expected: 'map' }],
      ['wrong-form', { view: 'card' }, 'view', { expected: 'map' }],
      [
        'wrong-form',
        { fields: [{ name: 'A', type: 'text', from: 'maybe' }] },
        'fields.0.from',
        { expected: 'flag' },
      ],
      ['name-missing', { fields: [{ type: 'text' }] }, 'fields.0'],
      ['type-missing', { fields: [{ name: 'A' }] }, 'fields.0'],
      [
        'type-unknown',
        { fields: [{ name: 'A', type: 'mony' }] },
        'fields.0.type',
        { near: 'money' },
      ],
      [
        'type-unknown',
        { fields: [{ name: 'A', type: 'link' }] },
        'fields.0.type',
        { near: 'text' },
      ],
      [
        'type-unknown',
        { fields: [{ name: 'A', type: 'select' }] },
        'fields.0.type',
        { near: 'choice' },
      ],
      [
        'key-unknown',
        { fields: [{ name: 'A', type: 'text', uint: 'mm' }] },
        'fields.0.uint',
        { near: 'unit' },
      ],
      ['options-missing', { fields: [{ name: 'A', type: 'choice' }] }, 'fields.0'],
      [
        'options-missing',
        { fields: [{ name: 'A', type: 'choice', options: [] }] },
        'fields.0',
      ],
      [
        'options-not-list',
        { fields: [{ name: 'A', type: 'choice', options: 'yes' }] },
        'fields.0.options',
      ],
      [
        'option-repeated',
        { fields: [{ name: 'A', type: 'choice', options: ['yes', 'Yes'] }] },
        'fields.0.options.1',
      ],
      [
        'tone-unknown',
        { fields: [{ name: 'A', type: 'choice', options: [{ yes: 'redy' }] }] },
        'fields.0.options.0.yes',
        { near: 'ready' },
      ],
      ['place-unknown', { view: { crad: 'Shot' } }, 'view.crad', { near: 'card' }],
      [
        'field-unknown',
        { fields: FIELDS, view: { card: ['Price', 'Shto'] } },
        'view.card.1',
        { near: 'Shot' },
      ],
      [
        'type-unfit',
        { fields: FIELDS, view: { sum: 'Shot' } },
        'view.sum',
        { known: ['number', 'money'] },
      ],
      ['type-unfit', { fields: FIELDS, view: { group: 'Shot' } }, 'view.group'],
      ['type-unfit', { fields: FIELDS, view: { order: 'Price' } }, 'view.order'],
      ['type-unfit', { fields: FIELDS, view: { steps: 'Day' } }, 'view.steps'],
      [
        'wrong-form',
        { fields: FIELDS, view: { order: ['Day', 'Tolerance'] } },
        'view.order',
        { expected: 'one' },
      ],
      [
        'sum-per-unit',
        { fields: FIELDS, view: { sum: ['Price', 'Rate'] } },
        'view.sum.1',
        { word: 'min' },
      ],
      [
        'word-taken',
        {
          fields: [
            { name: 'A', type: 'text' },
            { name: 'a', type: 'text' },
          ],
        },
        'fields.1.name',
      ],
    ];
    for (const [code, header, path, args = {}] of wrong) {
      const { problems } = readFields(header);
      expect(problems.map((one) => [one.code, one.path.join('.')])).toEqual([
        [code, path],
      ]);
      expect(problems[0]?.args).toMatchObject(args);
      expect(problems[0]?.level).toBe(
        /^(type|key|tone|place)-unknown$/.test(code) ? 'warning' : 'error',
      );
    }
    expect(new Set(wrong.map(([code]) => code))).toEqual(new Set(FIELD_PROBLEM_CODES));
  });

  test('a field of a newer type stays, and is refused no place', () => {
    const { fields, view, problems } = readFields({
      fields: [{ name: 'Pose', type: 'pose3d' }],
      view: { sum: 'Pose' },
    });
    expect(problems.map(({ level }) => level)).toEqual(['warning']);
    expect(fields[0]).not.toHaveProperty('type');
    expect(view).toEqual({ sum: ['Pose'] });
  });
});

describe('a value read as another type', () => {
  const field = (more: Partial<Field>): Field => ({
    ...{ name: 'A', keys: [], words: ['A'], units: [], options: [] },
    ...more,
  });
  const text = (value: string): Value => ({ type: 'text', value });
  test.each<[string, Value, Partial<Field>, Value | undefined]>([
    ['its own', text('a'), { type: 'text' }, { type: 'text', value: 'a' }],
    [
      'no known type',
      EACH[4] ?? text(''),
      {},
      { type: 'choice', value: 'no', tone: 'out' },
    ],
    [
      'a number in a text',
      text('0.20 mm'),
      { type: 'number' },
      { type: 'number', value: 0.2, unit: 'mm' },
    ],
    [
      'a number without its unit',
      text('0.2'),
      { type: 'number', units: ['mm'] },
      { type: 'number', value: 0.2, unit: 'mm' },
    ],
    ['too many digits', text('0.12345678901234567891'), { type: 'number' }, undefined],
    ['a leading zero', text('012'), { type: 'number' }, undefined],
    [
      'money in a text',
      text('0.07 USD'),
      { type: 'money' },
      { type: 'money', value: { amount: '0.07', currency: 'USD' } },
    ],
    ['money without a currency', text('0.07'), { type: 'money' }, undefined],
    [
      'a number of a currency',
      { type: 'number', value: 1e-7, unit: 'USD' },
      { type: 'money' },
      { type: 'money', value: { amount: '0.0000001', currency: 'USD' } },
    ],
    [
      'a number of something else',
      { type: 'number', value: 5, unit: 'mm' },
      { type: 'money' },
      undefined,
    ],
    [
      'money as a number',
      { type: 'money', value: { amount: '1', currency: 'USD' } },
      { type: 'number' },
      undefined,
    ],
    [
      'money as a text',
      EACH[2] ?? text(''),
      { type: 'text' },
      { type: 'text', value: '0.0675 USD / min' },
    ],
    [
      'a day in a text',
      text('2026-12-31'),
      { type: 'date' },
      { type: 'date', value: '2026-12-31' },
    ],
    ['no day', text('soon'), { type: 'date' }, undefined],
    [
      'a record in a text',
      text('q7b2t5ex'),
      { type: 'relation' },
      { type: 'relation', value: ['q7b2t5ex'] },
    ],
    ['a file as a text', EACH[5] ?? text(''), { type: 'text' }, undefined],
    [
      'a text that was cut',
      { type: 'text', value: '12', cut: true },
      { type: 'number' },
      undefined,
    ],
    [
      'a word of the file',
      text('YES'),
      { type: 'choice', options: [{ word: 'yes', tone: 'ready' }] },
      { type: 'choice', value: 'yes', tone: 'ready' },
    ],
    [
      'a word that is none of them',
      text('perhaps'),
      { type: 'choice', options: [{ word: 'yes', tone: 'ready' }] },
      { type: 'choice', value: 'perhaps' },
    ],
  ])('%s', (_, value, by, read) => {
    expect(readAs(value, field(by))).toEqual(read);
  });

  test('a unit is written as the file writes it, and another one stays', () => {
    const units = { type: 'number' as const, units: ['mm', 'millimetre'] };
    const read = (unit?: string) =>
      readAs({ type: 'number', value: 2, ...(unit && { unit }) }, field(units));
    expect(read('Millimetre')).toEqual({ type: 'number', value: 2, unit: 'mm' });
    expect(read()).toEqual({ type: 'number', value: 2, unit: 'mm' });
    expect(read('cm')).toEqual({ type: 'number', value: 2, unit: 'cm' });
  });

  test('a choice is known by its words in any language, and has the tone of the file', () => {
    const value: Value = {
      ...{ type: 'choice', value: 'ok', tone: 'danger' },
      text: { en: 'Fits', de: 'Passt' },
    };
    const by = (word: string) =>
      readAs(value, field({ type: 'choice', options: [{ word, tone: 'ready' }] }));
    expect(by('passt')).toEqual({ type: 'choice', value: 'passt', tone: 'ready' });
    expect(by('other')).toEqual(value);
  });

  test('what lies beside a value stays there', () => {
    const kept = { ...text('5'), by: 'person' };
    const read = readAs(kept, field({ type: 'number' }));
    expect(read).toMatchObject({ type: 'number', value: 5 });
    expect(read).toHaveProperty('by', 'person');
  });

  test('every tone is one word', () => {
    expect(new Set(TONES.map(wordKey)).size).toBe(6);
  });
});
