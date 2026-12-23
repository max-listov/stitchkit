import { describe, expect, test } from 'bun:test';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { createDiagnosticJournal } from '../src/application/diagnostic-journal';
import {
  DiagnosticJournalFrameSchema,
  type DiagnosticJournalLimits,
  DiagnosticJournalSubmitResultSchema,
} from '../src/application/diagnostic-journal-contract';
import { createDiagnosticJournalManager } from '../src/application/diagnostic-journal-manager';
import { readDiagnosticJournal } from '../src/application/diagnostic-journal-reader';
import {
  createRotatingDiagnosticJournalStorage,
  type DiagnosticJournalStorage,
  DiagnosticJournalStorageError,
} from '../src/application/diagnostic-journal-storage';
import {
  type JsonValue,
  projectJson,
  projectJsonTracked,
} from '../src/internal/json-stringify';
import { isProvablyIdempotentJsonSchema } from '../src/internal/zod-idempotent-json';

const EPOCH = '00000000-0000-4000-8000-000000000042';
const BASE_LIMITS: DiagnosticJournalLimits = {
  maxEventBytes: 4_096,
  maxPendingItems: 128,
  maxPendingBytes: 128 * 1_024,
  maxFileBytes: 64 * 1_024,
  maxFiles: 5,
};

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function trackSafeParse<SCHEMA extends z.ZodType>(
  schema: SCHEMA,
): {
  readonly schema: SCHEMA;
  readonly getCalls: () => number;
  readonly reset: () => void;
} {
  let calls = 0;
  const wrapped = new Proxy(schema, {
    get(target, prop, receiver) {
      if (prop === 'safeParse') {
        return (input: unknown, params?: Parameters<SCHEMA['safeParse']>[1]) => {
          calls += 1;
          return target.safeParse(input, params);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  return {
    schema: wrapped,
    getCalls: () => calls,
    reset: () => {
      calls = 0;
    },
  };
}

function decodeBatchSequences(bytes: Uint8Array): number[] {
  return new TextDecoder()
    .decode(bytes)
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => DiagnosticJournalFrameSchema.parse(JSON.parse(line)).sequence);
}

function memoryStorage(
  options: {
    readonly initialFileBytes?: number;
    readonly maxFileBytes?: number;
    readonly onAppend?: (bytes: Uint8Array, callIndex: number) => Promise<void> | void;
  } = {},
): {
  readonly storage: DiagnosticJournalStorage;
  readonly lines: string[];
  readonly batches: Uint8Array[];
  readonly rotatedCalls: boolean[];
} {
  const lines: string[] = [];
  const batches: Uint8Array[] = [];
  const rotatedCalls: boolean[] = [];
  let currentFileBytes = options.initialFileBytes ?? 0;
  let rotations = 0;
  return {
    lines,
    batches,
    rotatedCalls,
    storage: {
      reclaimedStale: false,
      async append(bytes) {
        const callIndex = batches.length + 1;
        batches.push(bytes);
        if (options.onAppend) await options.onAppend(bytes, callIndex);
        let rotated = false;
        if (
          options.maxFileBytes !== undefined &&
          currentFileBytes > 0 &&
          currentFileBytes + bytes.byteLength > options.maxFileBytes
        ) {
          currentFileBytes = 0;
          rotations += 1;
          rotated = true;
        }
        rotatedCalls.push(rotated);
        const text = new TextDecoder().decode(bytes);
        for (const line of text.split('\n')) {
          if (line.length > 0) lines.push(line);
        }
        currentFileBytes += bytes.byteLength;
        return {
          currentFileBytes,
          retainedFiles: 1 + rotations,
          totalBytes: currentFileBytes,
          rotations,
          partialTails: 0,
          rotated,
        };
      },
      snapshot: () => ({
        currentFileBytes,
        retainedFiles: 1 + rotations,
        totalBytes: currentFileBytes,
        rotations,
        partialTails: 0,
      }),
      close: async () => undefined,
    },
  };
}

describe('projectJsonTracked mutation detection', () => {
  test('plain JSON values report mutated: false and projectJson omits the mutated property', () => {
    const samples: JsonValue[] = [
      null,
      true,
      false,
      0,
      42,
      -3.14,
      'hello',
      [],
      {},
      { a: 1, b: 'two', c: [true, false, null, { nested: 0 }] },
    ];
    for (const sample of samples) {
      const tracked = projectJsonTracked(sample);
      expect(tracked.ok).toBe(true);
      if (tracked.ok) {
        expect(tracked.value).toEqual(sample);
        expect(tracked.mutated).toBe(false);
      }
      const plain = projectJson(sample);
      expect(plain.ok).toBe(true);
      if (plain.ok) expect(plain.value).toEqual(sample);
      expect('mutated' in plain).toBe(false);
    }
  });

  test('marks mutated: true on every JSON projection change including own Symbol keys', () => {
    class CustomBox {
      x = 1;
    }
    class CustomArray extends Array<number> {}
    const subArr = new CustomArray();
    subArr.push(1, 2);

    const sparse: unknown[] = [1];
    sparse[2] = 3;

    const symKey = Symbol('secret');
    const withSymProp = { [symKey]: 'hidden', a: 1 };
    const arrayWithSym = Object.assign([1, 2], { [symKey]: 'hidden' });

    const nullProto: unknown = Object.assign(Object.create(null), { a: 1 });
    const withOwnProto: unknown = JSON.parse('{"__proto__":{"polluted":true},"a":1}');
    const throwingProtoProxy = new Proxy(
      { a: 1 },
      {
        getPrototypeOf() {
          throw new Error('proto trap threw');
        },
      },
    );

    const cases: Array<[string, unknown, JsonValue]> = [
      ['toJSON method', { v: { toJSON: () => 'custom' } }, { v: 'custom' }],
      ['Date toJSON', { at: new Date(0) }, { at: '1970-01-01T00:00:00.000Z' }],
      ['boxed number', { n: Object(7) }, { n: 7 }],
      ['boxed string', { s: Object('ok') }, { s: 'ok' }],
      ['boxed boolean', { b: Object(false) }, { b: false }],
      ['NaN', { n: Number.NaN }, { n: null }],
      ['+Infinity', { n: Number.POSITIVE_INFINITY }, { n: null }],
      ['-Infinity', { n: Number.NEGATIVE_INFINITY }, { n: null }],
      ['negative zero', { n: -0 }, { n: 0 }],
      ['undefined root', undefined, null],
      ['function root', () => 1, null],
      ['symbol root', Symbol('r'), null],
      ['undefined property dropped', { a: 1, b: undefined }, { a: 1 }],
      ['function property dropped', { a: 1, fn: () => 1 }, { a: 1 }],
      ['symbol property value dropped', { a: 1, s: Symbol('k') }, { a: 1 }],
      ['own symbol key on object dropped', withSymProp, { a: 1 }],
      ['own symbol key on array dropped', arrayWithSym, [1, 2]],
      ['undefined array element', [1, undefined], [1, null]],
      ['function array element', [() => 1], [null]],
      ['symbol array element', [Symbol('e')], [null]],
      ['sparse array hole', sparse, [1, null, 3]],
      ['own __proto__ key dropped', withOwnProto, { a: 1 }],
      ['Object.create(null)', nullProto, { a: 1 }],
      ['class instance', new CustomBox(), { x: 1 }],
      ['Map instance', new Map([['k', 1]]), {}],
      ['Set instance', new Set([1]), {}],
      ['RegExp instance', /abc/, {}],
      ['Array subclass', subArr, [1, 2]],
      ['throwing getPrototypeOf proxy', throwingProtoProxy, { a: 1 }],
    ];

    for (const [label, input, expectedValue] of cases) {
      const result = projectJsonTracked(input);
      expect(result.ok, label).toBe(true);
      if (result.ok) {
        expect(result.value, label).toEqual(expectedValue);
        expect(result.mutated, label).toBe(true);
      }
    }
  });

  test('own __proto__ holding a BigInt still refuses before dropping the key', () => {
    const protoBigInt = Object.defineProperty({ a: 1 }, '__proto__', {
      value: 1n,
      enumerable: true,
    });
    expect(projectJsonTracked(protoBigInt)).toEqual({
      ok: false,
      refusal: { reason: 'bigint', path: '__proto__' },
    });
  });
});

describe('isProvablyIdempotentJsonSchema and single-parse admission', () => {
  test('accepts provably idempotent JSON schemas, skips second safeParse when unmutated, and falls back when mutated', async () => {
    const ObjectSchema = z
      .object({
        message: z.string().min(1).max(64),
        code: z.string().length(3),
        count: z.number().int().nonnegative(),
        id: z.uuid(),
        email: z.email(),
        tags: z.array(z.string()).optional(),
      })
      .strict();
    const DiscriminatedSchema = z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('a'), value: z.number().multipleOf(2) }).strict(),
      z.object({ kind: z.literal('b'), label: z.enum(['x', 'y']) }).strict(),
    ]);
    const JsonSchema = z.json();
    const CompositeSchema = z.intersection(
      z.object({
        tuple: z.tuple([z.string()]).rest(z.boolean()),
        record: z.record(z.string(), z.number().nullable()),
      }),
      z.object({
        tag: z.templateLiteral(['ev-', z.number()]),
        lit: z.literal(['one', 2, true, null]).readonly(),
      }),
    );
    const OptionalTupleSchema = z.tuple([z.string().optional()]);

    for (const schema of [
      ObjectSchema,
      DiscriminatedSchema,
      JsonSchema,
      CompositeSchema,
      OptionalTupleSchema,
    ]) {
      expect(isProvablyIdempotentJsonSchema(schema)).toBe(true);
    }

    const trackedObject = trackSafeParse(ObjectSchema);
    const journal = createDiagnosticJournalManager(
      {
        eventSchema: trackedObject.schema,
        epoch: EPOCH,
        limits: BASE_LIMITS,
        lock: { policy: 'refuse', reclaimedStale: false },
      },
      memoryStorage().storage,
    );
    const trackedDisc = trackSafeParse(DiscriminatedSchema);
    const discJournal = createDiagnosticJournalManager(
      {
        eventSchema: trackedDisc.schema,
        epoch: EPOCH,
        limits: BASE_LIMITS,
        lock: { policy: 'refuse', reclaimedStale: false },
      },
      memoryStorage().storage,
    );
    const trackedJson = trackSafeParse(JsonSchema);
    const jsonJournal = createDiagnosticJournalManager(
      {
        eventSchema: trackedJson.schema,
        epoch: EPOCH,
        limits: BASE_LIMITS,
        lock: { policy: 'refuse', reclaimedStale: false },
      },
      memoryStorage().storage,
    );
    const trackedTuple = trackSafeParse(OptionalTupleSchema);
    const tupleJournal = createDiagnosticJournalManager(
      {
        eventSchema: trackedTuple.schema,
        epoch: EPOCH,
        limits: BASE_LIMITS,
        lock: { policy: 'refuse', reclaimedStale: false },
      },
      memoryStorage().storage,
    );

    try {
      // Unmutated event (including built-in min/max/length checks): exactly 1 safeParse call.
      const accepted = journal.submit({
        message: 'fast',
        code: 'abc',
        count: 3,
        id: EPOCH,
        email: 'ops@example.invalid',
      });
      expect(accepted).toEqual({ outcome: 'accepted', epoch: EPOCH, sequence: 1 });
      expect(Object.isFrozen(accepted)).toBe(true);
      expect(DiagnosticJournalSubmitResultSchema.parse(accepted)).toEqual(accepted);
      expect(trackedObject.getCalls()).toBe(1);

      // Mutated event (optional undefined key omitted): falls back to 2 safeParse calls.
      trackedObject.reset();
      const mutatedAccepted = journal.submit({
        message: 'with-undef',
        code: 'xyz',
        count: 4,
        id: EPOCH,
        email: 'ops@example.invalid',
        tags: undefined,
      });
      expect(mutatedAccepted).toEqual({ outcome: 'accepted', epoch: EPOCH, sequence: 2 });
      expect(trackedObject.getCalls()).toBe(2);

      // Discriminated union and z.json() run exactly 1 safeParse when unmutated.
      expect(discJournal.submit({ kind: 'a', value: 4 }).outcome).toBe('accepted');
      expect(trackedDisc.getCalls()).toBe(1);

      expect(jsonJournal.submit({ ok: [1, 'a', true, null] }).outcome).toBe('accepted');
      expect(trackedJson.getCalls()).toBe(1);
      trackedJson.reset();
      expect(jsonJournal.submit({ negZero: -0 }).outcome).toBe('accepted');
      expect(trackedJson.getCalls()).toBe(2);

      // Idempotent schema passing pass 1, mutated by projectJsonTracked ([undefined] -> [null]),
      // and refused on pass 2.
      expect(tupleJournal.submit([undefined])).toEqual({
        outcome: 'refused',
        reason: 'invalid',
      });
      expect(trackedTuple.getCalls()).toBe(2);
    } finally {
      await Promise.all([
        journal.close(),
        discJournal.close(),
        jsonJournal.close(),
        tupleJournal.close(),
      ]);
    }
  });

  test('z.lazy inspects memoized _zod.innerType once so stateful getters never diverge', async () => {
    let getterCalls = 0;
    const StatefulMemoLazy = z.lazy(() => {
      getterCalls += 1;
      return getterCalls === 1 ? z.string() : z.string().transform(Number);
    });
    expect(isProvablyIdempotentJsonSchema(StatefulMemoLazy)).toBe(true);
    expect(getterCalls).toBe(1);

    const { storage, lines } = memoryStorage();
    const journal = createDiagnosticJournalManager(
      {
        eventSchema: StatefulMemoLazy,
        epoch: EPOCH,
        limits: BASE_LIMITS,
        lock: { policy: 'refuse', reclaimedStale: false },
      },
      storage,
    );
    try {
      expect(journal.submit('42')).toEqual({
        outcome: 'accepted',
        epoch: EPOCH,
        sequence: 1,
      });
      await journal.flush();
      // Getter was memoized on first inspection; safeParse never invoked the second branch.
      expect(getterCalls).toBe(1);
      expect(lines).toHaveLength(1);
      const frame = DiagnosticJournalFrameSchema.parse(JSON.parse(lines[0] ?? ''));
      expect(frame.event).toBe('42');
      expect(StatefulMemoLazy.safeParse(frame.event).success).toBe(true);
    } finally {
      await journal.close();
    }

    // Negative control: when the memoized inner schema is non-idempotent, fail closed and refuse.
    let badCalls = 0;
    const NonIdempotentLazy = z.lazy(() => {
      badCalls += 1;
      return badCalls === 1 ? z.string().transform(Number) : z.string();
    });
    expect(isProvablyIdempotentJsonSchema(NonIdempotentLazy)).toBe(false);
    expect(badCalls).toBe(1);

    const trackedBad = trackSafeParse(NonIdempotentLazy);
    const badJournal = createDiagnosticJournalManager(
      {
        eventSchema: trackedBad.schema,
        epoch: EPOCH,
        limits: BASE_LIMITS,
        lock: { policy: 'refuse', reclaimedStale: false },
      },
      memoryStorage().storage,
    );
    try {
      expect(badJournal.submit('42')).toEqual({ outcome: 'refused', reason: 'invalid' });
      expect(trackedBad.getCalls()).toBe(2);
      expect(badCalls).toBe(1);
    } finally {
      await badJournal.close();
    }
  });

  test('fails closed on every non-idempotent Zod v4 schema and preserves second-pass refusal', async () => {
    class CustomPayload {
      constructor(readonly label: string) {}
    }

    class StatefulRegExp extends RegExp {
      private calls = 0;
      override test(input: string): boolean {
        this.calls += 1;
        return this.calls === 1 ? super.test(input) : false;
      }
    }

    let statefulFormatCalls = 0;
    const StatefulFormatSchema = z.stringFormat('once-only', () => {
      statefulFormatCalls += 1;
      return statefulFormatCalls === 1;
    });

    let statefulRefineCalls = 0;
    const StatefulRefineSchema = z.string().refine(() => {
      statefulRefineCalls += 1;
      return statefulRefineCalls === 1;
    });

    let maxLengthWhenCalls = 0;
    const maxLenCheck = z.maxLength(2);
    maxLenCheck._zod.def.when = () => {
      maxLengthWhenCalls += 1;
      return maxLengthWhenCalls > 1;
    };
    const CustomMaxLengthWhenSchema = z.string().check(maxLenCheck);

    let ltWhenCalls = 0;
    const ltCheck = z.lt(2);
    ltCheck._zod.def.when = () => {
      ltWhenCalls += 1;
      return ltWhenCalls > 1;
    };
    const CustomLtWhenSchema = z.number().check(ltCheck);

    const sym = Symbol('k');
    const SymbolObjectSchema = z.object({ [sym]: z.string(), a: z.number() });
    const UrlTopSchema = z.url();
    const HttpUrlTopSchema = z.httpUrl();
    const UrlMinTrimSchema = z.string().min(20).url();
    const UrlMaxNormalizeSchema = z.string().max(19).url({ normalize: true });
    const HttpUrlCheckSchema = z.string().min(20).check(z.httpUrl());
    const UrlRecordSchema = z.record(z.string().min(20).url(), z.string());
    const EmailGlobalRegexSchema = z.email({ pattern: /@/g });
    const SubclassRegexSchema = z.string().regex(new StatefulRegExp('^a+$'));
    const EmailSubclassRegexSchema = z.email({ pattern: new StatefulRegExp('@') });
    const OwnTestRegex = /^a+$/;
    Object.defineProperty(OwnTestRegex, 'test', { value: () => true });
    const OwnTestRegexSchema = z.string().regex(OwnTestRegex);

    const TransformSchema = z.string().transform((value) => Number(value));
    const CoerceDateSchema = z.coerce.date();
    const CoerceStringSchema = z.coerce.string();
    const CoerceNumberSchema = z.coerce.number();
    const CoerceBooleanSchema = z.coerce.boolean();
    const DefaultBelowMinSchema = z.number().min(10).default(1);
    const OverwriteShrinkSchema = z
      .string()
      .min(2)
      .overwrite((value) => value.slice(0, 1));
    const XorStripStrictSchema = z.xor([
      z.object({ a: z.string() }),
      z.object({ a: z.string() }).strict(),
    ]);
    const PropertyCheckSchema = z
      .object({ a: z.string() })
      .check(z.property('a', z.string().min(1)));
    const InstanceSchema = z.instanceof(CustomPayload);
    const ProtoShapeSchema = z.object({ ['__proto__']: z.string() });
    const GlobalRegexSchema = z.string().regex(/a/g);
    const StickyRegexSchema = z.string().regex(/a/y);
    const BigIntLiteralSchema = z.literal(1n);
    const PrefaultSchema = z.string().prefault('x');
    const CatchSchema = z.string().catch('x');
    const PipeSchema = z.string().pipe(z.string());
    const BadCatchallSchema = z.object({ a: z.string() }).catchall(z.date());
    const BadTupleRestSchema = z.tuple([z.string()]).rest(z.date());
    const BadRecordKeySchema = z.record(z.string().trim(), z.number());
    const BadRecordValueSchema = z.record(z.string(), z.number().default(1));
    const BadIntersectionSchema = z.intersection(
      z.object({ a: z.string() }),
      z.object({ b: z.date() }),
    );
    const makeGenerativeLazy = (): z.ZodType =>
      z.lazy(() => z.object({ next: makeGenerativeLazy().optional() }));
    const GenerativeLazySchema = makeGenerativeLazy();

    // Throwing `def.shape` getter must fail closed without throwing.
    const throwingShapeProbe = new Proxy(z.object({}), {
      get(target, prop, receiver) {
        if (prop === '_zod') {
          return {
            def: {
              type: 'object',
              get shape(): never {
                throw new Error('shape getter boom');
              },
            },
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    expect(isProvablyIdempotentJsonSchema(throwingShapeProbe)).toBe(false);

    for (const schema of [
      UrlTopSchema,
      HttpUrlTopSchema,
      UrlMinTrimSchema,
      UrlMaxNormalizeSchema,
      HttpUrlCheckSchema,
      UrlRecordSchema,
      SymbolObjectSchema,
      CustomMaxLengthWhenSchema,
      CustomLtWhenSchema,
      EmailGlobalRegexSchema,
      SubclassRegexSchema,
      EmailSubclassRegexSchema,
      OwnTestRegexSchema,
      TransformSchema,
      CoerceDateSchema,
      CoerceStringSchema,
      CoerceNumberSchema,
      CoerceBooleanSchema,
      DefaultBelowMinSchema,
      OverwriteShrinkSchema,
      XorStripStrictSchema,
      StatefulFormatSchema,
      StatefulRefineSchema,
      PropertyCheckSchema,
      InstanceSchema,
      ProtoShapeSchema,
      GlobalRegexSchema,
      StickyRegexSchema,
      BigIntLiteralSchema,
      PrefaultSchema,
      CatchSchema,
      PipeSchema,
      BadCatchallSchema,
      BadTupleRestSchema,
      BadRecordKeySchema,
      BadRecordValueSchema,
      BadIntersectionSchema,
      GenerativeLazySchema,
    ]) {
      expect(isProvablyIdempotentJsonSchema(schema)).toBe(false);
    }

    const refuseCases: Array<[string, z.ZodType, unknown]> = [
      ['url min trim', UrlMinTrimSchema, ' https://example.com '],
      ['url max normalize', UrlMaxNormalizeSchema, 'https://example.com'],
      ['check(httpUrl) trim', HttpUrlCheckSchema, ' https://example.com '],
      ['record url key trim', UrlRecordSchema, { ' https://example.com ': 'ok' }],
      ['symbol key object', SymbolObjectSchema, { [sym]: 'secret', a: 1 }],
      ['custom when on maxLength', CustomMaxLengthWhenSchema, 'toolong'],
      ['custom when on lt', CustomLtWhenSchema, 10],
      ['RegExp subclass in regex()', SubclassRegexSchema, 'aaa'],
      ['RegExp subclass in email()', EmailSubclassRegexSchema, 'a@b'],
      ['string transform to number', TransformSchema, '42'],
      ['default below min', DefaultBelowMinSchema, undefined],
      ['overwrite violating min', OverwriteShrinkSchema, 'ab'],
      ['z.xor strip vs strict', XorStripStrictSchema, { a: 'ok', extra: 1 }],
      ['stateful stringFormat', StatefulFormatSchema, 'abc'],
      ['stateful refine', StatefulRefineSchema, 'abc'],
      ['instanceof CustomPayload', InstanceSchema, new CustomPayload('hi')],
    ];

    for (const [label, schema, event] of refuseCases) {
      const tracked = trackSafeParse(schema);
      const journal = createDiagnosticJournalManager(
        {
          eventSchema: tracked.schema,
          epoch: EPOCH,
          limits: BASE_LIMITS,
          lock: { policy: 'refuse', reclaimedStale: false },
        },
        memoryStorage().storage,
      );
      try {
        const result = journal.submit(event);
        expect(result, label).toEqual({ outcome: 'refused', reason: 'invalid' });
        expect(Object.isFrozen(result), label).toBe(true);
        expect(tracked.getCalls(), label).toBe(2);
      } finally {
        await journal.close();
      }
    }

    // Non-idempotent schemas where pass 2 still succeeds must still execute 2 safeParse calls.
    for (const [schema, event] of [
      [CoerceDateSchema, '2026-12-05T00:00:00.000Z'],
      [CoerceStringSchema, 123],
      [CoerceNumberSchema, '42'],
      [CoerceBooleanSchema, 1],
      [EmailGlobalRegexSchema, 'a@b'],
      [PropertyCheckSchema, { a: 'ok' }],
    ] as const) {
      const tracked = trackSafeParse(schema);
      const journal = createDiagnosticJournalManager(
        {
          eventSchema: tracked.schema,
          epoch: EPOCH,
          limits: BASE_LIMITS,
          lock: { policy: 'refuse', reclaimedStale: false },
        },
        memoryStorage().storage,
      );
      try {
        expect(journal.submit(event).outcome).toBe('accepted');
        expect(tracked.getCalls()).toBe(2);
      } finally {
        await journal.close();
      }
    }
  });
});

describe('single-pass UTF-8 sizing, eager epoch validation, coalescing, and failures', () => {
  test('refuses invalid epoch eagerly at manager creation', () => {
    expect(() =>
      createDiagnosticJournalManager(
        {
          eventSchema: z.object({ msg: z.string() }),
          epoch: 'not-a-uuid',
          limits: BASE_LIMITS,
          lock: { policy: 'refuse', reclaimedStale: false },
        },
        memoryStorage().storage,
      ),
    ).toThrow();
  });

  test('enforces exact UTF-8 byte boundaries for multi-byte chars and lone surrogates', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stitchkit-journal-utf8-'));
    try {
      const path = join(directory, 'utf8.jsonl');
      const EventSchema = z.object({ text: z.string() }).strict();
      const sample = { text: '🚀日本語\uD800' };
      const exactEventBytes = Buffer.byteLength(JSON.stringify(sample), 'utf8');
      const exactFrameBytes = Buffer.byteLength(
        `${JSON.stringify({ schemaVersion: 1, epoch: EPOCH, sequence: 1, event: sample })}\n`,
        'utf8',
      );

      // Exact maxEventBytes accepts; 1 byte tighter refuses without consuming a sequence.
      const tightEvent = createDiagnosticJournalManager(
        {
          eventSchema: EventSchema,
          epoch: EPOCH,
          limits: { ...BASE_LIMITS, maxEventBytes: exactEventBytes - 1 },
          lock: { policy: 'refuse', reclaimedStale: false },
        },
        memoryStorage().storage,
      );
      try {
        expect(tightEvent.submit(sample)).toEqual({
          outcome: 'refused',
          reason: 'oversized',
        });
        expect(tightEvent.getStatus().lastAcceptedSequence).toBeUndefined();
      } finally {
        await tightEvent.close();
      }

      // Exact maxFileBytes accepts; 1 byte tighter refuses without consuming a sequence.
      const tightFile = createDiagnosticJournalManager(
        {
          eventSchema: EventSchema,
          epoch: EPOCH,
          limits: {
            ...BASE_LIMITS,
            maxEventBytes: exactEventBytes,
            maxFileBytes: exactFrameBytes - 1,
          },
          lock: { policy: 'refuse', reclaimedStale: false },
        },
        memoryStorage().storage,
      );
      try {
        expect(tightFile.submit(sample)).toEqual({
          outcome: 'refused',
          reason: 'oversized',
        });
        expect(tightFile.getStatus().lastAcceptedSequence).toBeUndefined();
      } finally {
        await tightFile.close();
      }

      // Real on-disk write at exact maxEventBytes and exact maxFileBytes round-trips through reader.
      const journal = await createDiagnosticJournal({
        eventSchema: EventSchema,
        path,
        limits: {
          ...BASE_LIMITS,
          maxEventBytes: exactEventBytes,
          maxFileBytes: exactFrameBytes,
        },
      });
      try {
        expect(journal.submit(sample)).toMatchObject({
          outcome: 'accepted',
          sequence: 1,
        });
        await journal.flush();
      } finally {
        await journal.close();
      }

      expect((await stat(path)).size).toBe(exactFrameBytes);
      const readBack = [];
      for await (const entry of readDiagnosticJournal({
        paths: [path],
        eventSchema: EventSchema,
        maxLineBytes: exactFrameBytes,
      })) {
        readBack.push(entry);
      }
      expect(readBack).toHaveLength(1);
      expect(readBack[0]?.type).toBe('frame');
      if (readBack[0]?.type === 'frame') {
        expect(readBack[0].frame.sequence).toBe(1);
        expect(readBack[0].frame.event).toEqual(sample);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('coalesces rapid submits into far fewer storage appends and preserves strict order on disk', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stitchkit-journal-coalesce-'));
    try {
      const path = join(directory, 'coalesce.jsonl');
      const EventSchema = z.object({ index: z.number().int().nonnegative() }).strict();
      const baseStorage = await createRotatingDiagnosticJournalStorage({
        path,
        maxFileBytes: BASE_LIMITS.maxFileBytes,
        maxFiles: BASE_LIMITS.maxFiles,
        mode: 0o600,
        lock: 'refuse',
        scan: 'tails',
        onStartupRefusal: 'quarantine',
        compression: 'none',
        onCompressionFailure: () => undefined,
        epoch: EPOCH,
      });
      let appendCalls = 0;
      const wrappedStorage: DiagnosticJournalStorage = {
        reclaimedStale: baseStorage.reclaimedStale,
        append(bytes) {
          appendCalls += 1;
          return baseStorage.append(bytes);
        },
        snapshot: () => baseStorage.snapshot(),
        close: () => baseStorage.close(),
      };

      const journal = createDiagnosticJournalManager(
        {
          eventSchema: EventSchema,
          epoch: EPOCH,
          limits: { ...BASE_LIMITS, maxPendingItems: 256, maxPendingBytes: 256 * 1_024 },
          lock: { policy: 'refuse', reclaimedStale: false },
        },
        wrappedStorage,
      );
      try {
        for (let index = 0; index < 100; index += 1) {
          expect(journal.submit({ index })).toEqual({
            outcome: 'accepted',
            epoch: EPOCH,
            sequence: index + 1,
          });
        }
        await expect(journal.flush()).resolves.toMatchObject({
          outcome: 'settled',
          throughSequence: 100,
          settledSequence: 100,
        });
        expect(appendCalls).toBeLessThan(10);
        expect(journal.getStatus()).toMatchObject({
          written: 100,
          failedRecords: 0,
          pendingItems: 0,
          pendingBytes: 0,
          lastAcceptedSequence: 100,
          lastWrittenSequence: 100,
          lastSettledSequence: 100,
        });
      } finally {
        await journal.close();
      }

      const records: Array<{ sequence: number; index: number }> = [];
      for await (const entry of readDiagnosticJournal({
        paths: [path],
        eventSchema: EventSchema,
        maxLineBytes: BASE_LIMITS.maxFileBytes,
      })) {
        expect(entry.type).toBe('frame');
        if (entry.type === 'frame') {
          records.push({
            sequence: entry.frame.sequence,
            index: entry.frame.event.index,
          });
        }
      }
      expect(records).toEqual(
        Array.from({ length: 100 }, (_, index) => ({ sequence: index + 1, index })),
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('caps batch at remaining current-file space (maxFileBytes - currentFileBytes) without premature rotation', async () => {
    const EventSchema = z.object({ step: z.number().int() }).strict();
    // Single frame bytes for `{ step: N }` with single-digit N is 94 bytes.
    const singleFrameBytes = Buffer.byteLength(
      `${JSON.stringify({ schemaVersion: 1, epoch: EPOCH, sequence: 1, event: { step: 1 } })}\n`,
      'utf8',
    );
    // File already holds 1 frame; room for exactly 2 more frames before rotating (3 frames total).
    const maxFileBytes = singleFrameBytes * 3;
    const { storage, batches, rotatedCalls } = memoryStorage({
      initialFileBytes: singleFrameBytes,
      maxFileBytes,
    });
    const journal = createDiagnosticJournalManager(
      {
        eventSchema: EventSchema,
        epoch: EPOCH,
        limits: { ...BASE_LIMITS, maxFileBytes },
        lock: { policy: 'refuse', reclaimedStale: false },
      },
      storage,
    );
    try {
      // Submit 4 frames synchronously: batch 1 must take ONLY [1, 2] into remaining space without
      // rotating; batch 2 must rotate once and take [3, 4] into the fresh file.
      for (let step = 1; step <= 4; step += 1) {
        expect(journal.submit({ step })).toMatchObject({
          outcome: 'accepted',
          sequence: step,
        });
      }
      await expect(journal.flush()).resolves.toMatchObject({
        outcome: 'settled',
        settledSequence: 4,
      });

      expect(batches).toHaveLength(2);
      expect(decodeBatchSequences(batches[0] ?? new Uint8Array())).toEqual([1, 2]);
      expect(decodeBatchSequences(batches[1] ?? new Uint8Array())).toEqual([3, 4]);
      expect(rotatedCalls).toEqual([false, true]);
      expect(journal.getStatus()).toMatchObject({
        written: 4,
        rotations: 1,
        currentFileBytes: singleFrameBytes * 2,
      });
    } finally {
      await journal.close();
    }
  });

  test('splits coalesced batches at rotation boundaries so no generation ever exceeds maxFileBytes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stitchkit-journal-rotate-batch-'));
    try {
      const path = join(directory, 'rotate.jsonl');
      const EventSchema = z
        .object({ index: z.number().int().nonnegative(), pad: z.string() })
        .strict();
      const maxFileBytes = 320;
      const journal = await createDiagnosticJournal({
        eventSchema: EventSchema,
        path,
        limits: {
          maxEventBytes: 128,
          maxPendingItems: 128,
          maxPendingBytes: 64 * 1_024,
          maxFileBytes,
          maxFiles: 20,
        },
      });
      const totalEvents = 30;
      try {
        for (let index = 0; index < totalEvents; index += 1) {
          expect(journal.submit({ index, pad: 'x'.repeat(18) }).outcome).toBe('accepted');
        }
        await expect(journal.flush()).resolves.toMatchObject({
          outcome: 'settled',
          settledSequence: totalEvents,
        });
        const status = journal.getStatus();
        expect(status.written).toBe(totalEvents);
        expect(status.rotations).toBeGreaterThanOrEqual(5);
      } finally {
        await journal.close();
      }

      const files = (await readdir(directory))
        .filter((name) => name.startsWith('rotate.jsonl') && !name.endsWith('.lock'))
        .sort((left, right) => {
          const gen = (name: string): number =>
            name === 'rotate.jsonl' ? 0 : Number(name.slice('rotate.jsonl.'.length));
          return gen(right) - gen(left);
        });
      expect(files.length).toBeGreaterThan(1);

      const fullPaths = files.map((name) => join(directory, name));
      for (const file of fullPaths) {
        const info = await stat(file);
        expect(info.size).toBeLessThanOrEqual(maxFileBytes);
      }

      const sequences: number[] = [];
      for await (const entry of readDiagnosticJournal({
        paths: fullPaths,
        eventSchema: EventSchema,
        maxLineBytes: maxFileBytes,
      })) {
        expect(entry.type).toBe('frame');
        if (entry.type === 'frame') sequences.push(entry.frame.sequence);
      }
      expect(sequences).toEqual(
        Array.from({ length: totalEvents }, (_, index) => index + 1),
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('mid-batch write failure reports firstSequence, calls onFailure once, and drains queued frames', async () => {
    const EventSchema = z.object({ step: z.number().int() }).strict();
    const holdFirst = deferred();
    const holdSecond = deferred();
    const failures: Array<{ phase: string; sequence?: number }> = [];

    const { storage, batches, lines } = memoryStorage({
      async onAppend(_bytes, callIndex) {
        if (callIndex === 1) await holdFirst.promise;
        if (callIndex === 2) {
          await holdSecond.promise;
          throw new DiagnosticJournalStorageError('write', 'disk full');
        }
      },
    });

    const journal = createDiagnosticJournalManager(
      {
        eventSchema: EventSchema,
        epoch: EPOCH,
        limits: { ...BASE_LIMITS, maxPendingItems: 16, maxFileBytes: 420 },
        lock: { policy: 'refuse', reclaimedStale: false },
        onFailure: ({ phase, sequence }) => {
          failures.push({ phase, ...(sequence !== undefined && { sequence }) });
        },
      },
      storage,
    );

    try {
      // Batch 1: sequences 1 and 2 succeed after holdFirst releases (2 * 94 = 188 bytes).
      journal.submit({ step: 1 });
      journal.submit({ step: 2 });
      await Promise.resolve();
      holdFirst.resolve();
      await expect(journal.flush()).resolves.toMatchObject({
        outcome: 'settled',
        settledSequence: 2,
      });

      // Remaining budget in current file is 420 - 188 = 232 bytes -> fits exactly 2 frames ([3, 4]),
      // leaving [5, 6, 7] queued in channel for drainFailedBatch after batch 2 fails.
      for (let step = 3; step <= 7; step += 1) {
        expect(journal.submit({ step })).toMatchObject({
          outcome: 'accepted',
          sequence: step,
        });
      }
      await Promise.resolve();
      holdSecond.resolve();
      await expect(journal.flush()).resolves.toMatchObject({
        outcome: 'settled',
        state: 'failed',
        settledSequence: 7,
      });
      await Promise.resolve();

      expect(batches).toHaveLength(2);
      expect(decodeBatchSequences(batches[0] ?? new Uint8Array())).toEqual([1, 2]);
      expect(decodeBatchSequences(batches[1] ?? new Uint8Array())).toEqual([3, 4]);
      expect(
        lines.map(
          (line) => DiagnosticJournalFrameSchema.parse(JSON.parse(line)).sequence,
        ),
      ).toEqual([1, 2]);
      expect(failures).toEqual([{ phase: 'write', sequence: 3 }]);
      expect(journal.getStatus()).toMatchObject({
        state: 'failed',
        written: 2,
        failedRecords: 5,
        pendingItems: 0,
        pendingBytes: 0,
        lastWrittenSequence: 2,
        lastSettledSequence: 7,
        lastFailure: { phase: 'write', sequence: 3 },
      });
    } finally {
      await journal.close();
    }
  });

  test('mid-batch rotation failure reports rotation phase with firstSequence and drains remaining frames', async () => {
    const EventSchema = z.object({ step: z.number().int() }).strict();
    const failures: Array<{ phase: string; sequence?: number }> = [];
    const { storage, batches } = memoryStorage({
      onAppend(_bytes, callIndex) {
        if (callIndex === 1) {
          throw new DiagnosticJournalStorageError('rotation', 'rename failed');
        }
      },
    });

    const journal = createDiagnosticJournalManager(
      {
        eventSchema: EventSchema,
        epoch: EPOCH,
        limits: { ...BASE_LIMITS, maxPendingItems: 16, maxFileBytes: 240 },
        lock: { policy: 'refuse', reclaimedStale: false },
        onFailure: ({ phase, sequence }) => {
          failures.push({ phase, ...(sequence !== undefined && { sequence }) });
        },
      },
      storage,
    );

    try {
      // maxFileBytes = 240 fits exactly 2 frames ([1, 2]) in batch 1; [3, 4, 5] stay queued and
      // are drained by drainFailedBatch without calling storage.append a second time.
      for (let step = 1; step <= 5; step += 1) {
        journal.submit({ step });
      }
      await expect(journal.flush()).resolves.toMatchObject({
        outcome: 'settled',
        state: 'failed',
        settledSequence: 5,
      });
      await Promise.resolve();

      expect(batches).toHaveLength(1);
      expect(decodeBatchSequences(batches[0] ?? new Uint8Array())).toEqual([1, 2]);
      expect(failures).toEqual([{ phase: 'rotation', sequence: 1 }]);
      expect(journal.getStatus()).toMatchObject({
        state: 'failed',
        written: 0,
        failedRecords: 5,
        rotationFailures: 1,
        pendingItems: 0,
        pendingBytes: 0,
        lastSettledSequence: 5,
        lastFailure: { phase: 'rotation', sequence: 1 },
      });
    } finally {
      await journal.close();
    }
  });
});
