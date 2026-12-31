import { expect, test } from 'bun:test';
import { z } from 'zod';
import {
  type ContractDef,
  defineContract,
  defineErrors,
} from '../src/entrypoints/contract';
import { liveFeedStream } from '../src/entrypoints/live';
import { defineSnapshot } from '../src/entrypoints/realtime';
import {
  generateSwiftSDK as generateFiles,
  type SwiftSDKOptions,
  type SwiftSDKService,
} from '../src/entrypoints/server';
import { control, exampleContract, selection, state } from './fixtures/swift-sdk/example';

/** The client as one text; what stands in which file has a test of its own. */
const generateSwiftSDK = (options: SwiftSDKOptions) =>
  Object.values(generateFiles(options)).join('\n');

const items = (options: Partial<SwiftSDKService> = {}) => ({
  services: { items: { contract: exampleContract(), operations: ['read'], ...options } },
});

/** A client with one operation answering `output`, and `input` when there is one. */
function client(
  output: z.ZodType,
  more: Omit<SwiftSDKOptions, 'services'> & { input?: z.ZodType } = {},
) {
  const { input, ...options } = more;
  const contract = defineContract(
    { prefix: 'demo' },
    {
      read: { method: 'POST', path: '/', desc: 'Read', ...(input && { input }), output },
    },
  );
  return generateSwiftSDK({ services: { demo: { contract } }, ...options });
}

/** The declaration of one type, whole. */
function type(source: string, name: string) {
  const start = source.search(new RegExp(`^nonisolated (struct|enum) ${name}(?=:)`, 'm'));
  if (start < 0) throw new Error(`${name} is not declared`);
  return source.slice(start, source.indexOf('\n}\n', start) + 2);
}

const declared = (source: string) =>
  [...source.matchAll(/^nonisolated (?:struct|enum) ([^\s:]+)/gm)].map(
    (match) => match[1],
  );

test('Swift operations and events are deterministic and check names every file that differs', () => {
  const events = { state, count: defineSnapshot('/count', z.number().int()) };
  const build = (contract: ContractDef, operations: string[], more = {}) =>
    generateFiles({ services: { items: { contract, operations } }, events, ...more });
  const files = build(exampleContract(), ['update', 'read']);
  expect(build(exampleContract(), ['read', 'update'], { check: files })).toEqual(files);
  expect(Object.keys(files)).toEqual([
    'API+ItemsService.swift',
    'API+ItemsTypes.swift',
    'API+SnapshotsTypes.swift',
    'API.swift',
    'StitchClient.swift',
    'StitchErrors.swift',
    'StitchSnapshots.swift',
    'StitchStub.swift',
    'StitchTransport.swift',
    'StitchValues.swift',
  ]);
  const source = Object.values(files).join('\n');
  expect(source).toContain('struct StateSnapshot: Codable, Hashable, Sendable');
  expect(source).toContain('try await request("/updates/state")');
  expect(source).toContain('maxBytes: 4096, next: next');
  expect(source).toContain('func watchState(');
  expect(source).not.toContain('func other');
  const { 'API.swift': _, ...partial } = files;
  expect(() =>
    build(exampleContract('/v2/:id'), ['read', 'update'], {
      check: { ...partial, 'API+Gone.swift': '' },
    }),
  ).toThrow(
    'stale: API+Gone.swift is no longer generated, API+ItemsService.swift differs, API.swift is missing',
  );
  expect(() => build(exampleContract(), ['removed'])).toThrow('items.removed');
});

test('Swift snapshot watches share one receive boundary and preserve observed closure metadata', () => {
  const source = generateSwiftSDK({
    events: { state, count: defineSnapshot('/count', z.number().int(), 128) },
  });
  expect(source).toContain('struct StitchSnapshotEnded');
  expect(source.match(/session\.webSocketTask\(/g)).toHaveLength(1);
  expect(source.match(/try await socket\.receive\(\)/g)).toHaveLength(1);
  expect(source).toContain('socket.maximumMessageSize = maxBytes');
  expect(source).toContain('maxBytes: 128, next: next');
  expect(source).toContain('socket.response as? HTTPURLResponse');
  expect(source).toContain('socket.closeCode');
  expect(source).not.toContain('socket.closeReason');
  expect(generateSwiftSDK(items())).not.toContain('webSocketTask(');
});

test('Swift projections require each named field and read nothing else of the response', () => {
  const projected = generateSwiftSDK(selection);
  expect(type(projected, 'ItemsReadOutput')).not.toContain('internal');
  expect(() => generateSwiftSDK(items({ projections: { read: ['removed'] } }))).toThrow(
    'items.read.output.removed',
  );
  expect(() => generateSwiftSDK(items({ projections: { update: ['ok'] } }))).toThrow(
    'unselected',
  );
  expect(() => generateSwiftSDK(items({ operations: ['read', 'read'] }))).toThrow(
    'twice',
  );
  const contract = defineContract(
    { prefix: 'demo' },
    {
      read: {
        method: 'GET',
        path: '/',
        desc: 'Read',
        output: z.object({ bad: z.tuple([z.string()]), ok: z.string() }),
      },
    },
  );
  expect(() => generateSwiftSDK({ services: { demo: { contract } } })).toThrow(
    'demo.read.output.bad',
  );
  expect(
    generateSwiftSDK({ services: { demo: { contract, projections: { read: ['ok'] } } } }),
  ).toContain('var ok: String');
});

test('a projection reads a response whose schema has an id', () => {
  const output = z.object({ a: z.string(), b: z.string() }).meta({ id: 'Whole' });
  const contract = defineContract(
    { prefix: 'demo' },
    { read: { method: 'GET', path: '/', desc: 'Read', output } },
  );
  const source = generateSwiftSDK({
    services: { demo: { contract, projections: { read: ['a'] } } },
  });
  expect(type(source, 'DemoReadOutput')).not.toContain('var b');
  expect(declared(source)).not.toContain('Whole');
});

test('without operations a service takes everything its contract serves over HTTP', () => {
  const contract = defineContract(
    { prefix: 'demo' },
    {
      'job.sleep-now': { method: 'POST', path: '/a', desc: 'A', output: z.string() },
      local: {
        method: 'POST',
        path: '/b',
        desc: 'B',
        output: z.string(),
        expose: ['CLI'],
      },
    },
  );
  const source = generateSwiftSDK({ services: { demo: { contract } } });
  expect(source).toContain('func jobSleepNow(');
  expect(source).not.toContain('func local(');
  expect(() =>
    generateSwiftSDK({ services: { demo: { contract, operations: ['local'] } } }),
  ).toThrow('demo.local: the operation is not served over HTTP');
});

test('one schema is one Swift type across operations and services, and every operation keeps its names', () => {
  const peer = z.object({ machine: z.string().max(9), session: z.string() });
  const status = z.enum(['on', 'off']);
  const make = (prefix: string) =>
    defineContract(
      { prefix },
      {
        get: {
          method: 'POST',
          path: '/get',
          desc: 'Get',
          input: z.object({ peer }),
          output: z.object({ peer, status }),
        },
        list: {
          method: 'POST',
          path: '/list',
          desc: 'List',
          // Written again, with a limit only the service checks.
          output: z.object({
            peers: z.array(z.object({ session: z.string(), machine: z.string() })),
            status,
          }),
        },
        stop: {
          method: 'POST',
          path: '/stop',
          desc: 'Stop',
          input: z.object({ peer }),
          output: z.object({ peer, status }),
        },
      },
    );
  const services = { one: { contract: make('one') }, two: { contract: make('two') } };
  const source = generateSwiftSDK({ services });
  const inside = declared(source).filter((name) =>
    /^(API|One|Two|Peer|Status)/.test(name ?? ''),
  );
  // An input is the form of its own call; an equal answer is the same type.
  expect(inside.toSorted()).toEqual([
    'API',
    'OneGetInput',
    'OneGetOutput',
    'OneListOutput',
    'OneService',
    'OneStopInput',
    'Peer',
    'Status',
    'TwoGetInput',
    'TwoService',
    'TwoStopInput',
  ]);
  for (const alias of ['OneStopOutput', 'TwoGetOutput', 'TwoStopOutput'])
    expect(source).toContain(`typealias ${alias} = OneGetOutput`);
  expect(source).toContain('input: TwoStopInput');
  const pinned = generateSwiftSDK({ services, types: { SessionAddress: peer } });
  expect(type(pinned, 'OneListOutput')).toContain('var peers: [SessionAddress]');
  expect(declared(pinned)).not.toContain('Peer');
  expect(() =>
    generateSwiftSDK({ services, types: { Gone: z.object({ x: z.null() }) } }),
  ).toThrow('types.Gone: no selected operation uses this schema');
  expect(() => generateSwiftSDK({ services, types: { A: peer, B: peer } })).toThrow(
    'types.B: the same shape is already named A',
  );
});

test('a schema with an id keeps it, and its input side is set apart only when it differs', () => {
  const user = z
    .object({ name: z.string(), role: z.string().default('x') })
    .meta({ id: 'User' });
  const team = z.object({ name: z.string(), role: z.string() }).meta({ id: 'Team' });
  const source = client(z.object({ user, team, users: z.array(user) }), {
    input: z.object({ user }),
  });
  expect(type(source, 'User')).toContain('var role: String\n');
  expect(type(source, 'UserInput')).toContain('var role: String?\n');
  expect(declared(source)).toContain('Team');
  expect(type(source, 'DemoReadOutput')).toContain('var users: [User]');
});

test('two shapes under one field name: the most used takes the word, a place names the other', () => {
  const near = z.object({ target: z.object({ a: z.string() }) });
  const source = client(
    z.object({
      one: z.object({ n: z.string(), ...near.shape }),
      two: z.object({ m: z.string(), ...near.shape }),
      three: z.object({ target: z.object({ b: z.string() }) }),
    }),
  );
  expect(type(source, 'Target')).toContain('var a: String');
  expect(type(source, 'DemoReadOutputThreeTarget')).toContain('var b: String');
});

test('literals are written by the initializer, except a boolean a caller has to state', () => {
  const source = client(z.object({ accepted: z.literal(true), protocol: z.literal(1) }), {
    input: z.object({ kind: z.literal('x'), confirm: z.literal(true), name: z.string() }),
  });
  const input = type(source, 'DemoReadInput');
  expect(input).toContain('init(confirm: Bool, name: String) {');
  expect(input).toContain('self.kind = "x"');
  expect(input).toContain('/// The contract accepts only `true`.');
  const output = type(source, 'DemoReadOutput');
  expect(output).toContain('let `protocol`: Int64');
  expect(output).toContain(
    'try fields.stitchPromise(self.`protocol` == 1, .`protocol`, "1")',
  );
  expect(output).toContain(
    'try fields.stitchPromise(self.accepted == true, .accepted, "true")',
  );
});

test('a union names its cases after what tells them apart, whichever way it is written', () => {
  const source = client(
    z.object({
      tagged: z.union([
        z.object({ kind: z.literal('a-b'), x: z.string() }),
        z.object({ kind: z.enum(['c', 'd']), x: z.string() }),
      ]),
      absent: z.union([
        z.object({ type: z.literal('stdio').optional(), command: z.string() }),
        z.object({ type: z.literal('http'), url: z.string() }),
      ]),
      leveled: z.union([
        z.object({ done: z.literal(true), ok: z.literal(true) }),
        z.object({ done: z.literal(true), ok: z.literal(false) }),
        z.object({ done: z.literal(false) }),
      ]),
      untagged: z.union([z.object({ card: z.string() }), z.object({ iban: z.string() })]),
      typed: z.union([z.string(), z.array(z.string()), z.null()]),
      spelled: z.union([z.literal('on'), z.literal('off')]),
    }),
  );
  const cases = (name: string) =>
    [...type(source, name).matchAll(/^ {4}case (\w+)/gm)].map((match) => match[1]);
  expect(cases('DemoReadOutputTagged')).toEqual(['aB', 'cOrD', 'unrecognized']);
  expect(cases('DemoReadOutputAbsent')).toEqual(['stdio', 'http', 'unrecognized']);
  expect(type(source, 'DemoReadOutputAbsent')).toContain(
    'value.tag("type", [.string("stdio")], orAbsent: true)',
  );
  expect(cases('DemoReadOutputLeveled')).toEqual([
    'doneOk',
    'doneNotOk',
    'notDone',
    'unrecognized',
  ]);
  expect(cases('DemoReadOutputUntagged')).toEqual(['card', 'iban', 'unrecognized']);
  expect(cases('DemoReadOutputTyped')).toEqual(['string', 'array', 'unrecognized']);
  expect(type(source, 'DemoReadOutput')).toContain('var typed: DemoReadOutputTyped?');
  expect(type(source, 'DemoReadOutputSpelled')).toContain('StitchOpenEnum');
});

test('any JSON value is one ready type, however the schema spells it', () => {
  const lazy: z.ZodType = z.lazy(() =>
    z.union([
      z.union([z.string(), z.number(), z.boolean(), z.null()]),
      z.array(lazy),
      z.record(z.string(), lazy),
    ]),
  );
  const build = (json: z.ZodType) => {
    const shape = z.object({
      value: json,
      list: z.array(json),
      params: z.record(z.string(), json),
      maybe: json.nullable().optional(),
    });
    return client(shape, { input: shape });
  };
  const known = build(z.unknown());
  expect(type(known, 'DemoReadOutput')).toContain('var params: [String: StitchJSON]');
  expect(build(z.json())).toBe(known);
  expect(build(lazy)).toBe(known);
  expect(build(z.json().meta({ id: 'Anything' }))).toBe(known);
});

test('a recursive schema that is not any JSON value is refused at the field it starts in', () => {
  const texts: z.ZodType = z.lazy(() =>
    z.union([z.string(), z.array(texts), z.record(z.string(), texts)]),
  );
  // One type short of JSON, and JSON with a bound: neither may pass for any value.
  const bounded: z.ZodType = z.lazy(() =>
    z.union([
      z.string().max(3),
      z.number(),
      z.boolean(),
      z.null(),
      z.array(bounded),
      z.record(z.string(), bounded),
    ]),
  );
  for (const recursive of [texts, bounded])
    expect(() => client(z.object({ list: z.array(recursive) }))).toThrow(
      'demo.read.output.list[]: recursive schemas are not supported',
    );
});

test('an object is told from words by language by the key no language has', () => {
  const words = z.record(z.string().regex(/^[a-z]{2}$/), z.string());
  const amount = z.object({ value: z.number(), unit: z.string() });
  for (const either of [z.union([amount, words]), z.union([words, amount])]) {
    const swift = client(z.object({ either }));
    expect(swift).toContain('if value.has("value")');
    expect(swift).toContain('if !value.has("value")');
  }
});

test('a schema Swift cannot hold is refused with the path of the field', () => {
  type Tree = { children: Tree[] };
  const tree: z.ZodType<Tree> = z.lazy(() => z.object({ children: z.array(tree) }));
  const refused: [z.ZodType, string][] = [
    [z.tuple([z.string()]), 'tuples'],
    [tree, 'recursive'],
    [z.date(), 'cannot describe schema'],
    [
      z.union([z.object({ a: z.string() }), z.object({ a: z.number() })]),
      'cannot be told apart',
    ],
    [z.union([z.string(), z.unknown()]), 'cannot be told apart'],
    // Any word may be a key here, `value` too.
    [
      z.union([z.object({ value: z.number() }), z.record(z.string(), z.string())]),
      'cannot be told apart',
    ],
    [z.object({ a: z.string() }).catchall(z.number()), 'typed rest'],
    [z.literal(['a', 1]), 'mixes'],
  ];
  for (const [bad, reason] of refused) {
    const build = () => client(z.object({ list: z.array(z.object({ bad })) }));
    expect(build).toThrow(reason);
    if (!(bad instanceof z.ZodDate)) expect(build).toThrow('demo.read.output.list[].bad');
  }
});

test('Swift rejects unsafe paths, URL values and names at the boundary', () => {
  const build = (path: string) =>
    generateSwiftSDK({
      services: {
        demo: {
          contract: defineContract(
            { prefix: 'demo' },
            { read: { method: 'GET', path, desc: 'Read', output: z.string() } },
          ),
        },
      },
    });
  expect(() => build('/(try segment(injected))')).toThrow('literal path');
  expect(() => build('/*rest')).toThrow('params.rest');
  const nested = defineContract(
    { prefix: 'demo' },
    {
      read: {
        method: 'GET',
        path: '/',
        desc: 'Read\n}\npublic let injected = 1',
        input: z.object({ data: z.object({ n: z.number() }) }),
        output: z.string(),
      },
    },
  );
  expect(() => generateSwiftSDK({ services: { demo: { contract: nested } } })).toThrow(
    'demo.read.input.data',
  );
  expect(client(z.enum(['a"\\(x)\n', 'b']))).toContain(
    'case "a\\"\\\\(x)\\u{a}": self = .aX',
  );
  expect(client(z.object({ a: z.string().describe('one\n} two') }))).toContain(
    '/// } two',
  );
  expect(() => generateSwiftSDK({})).toThrow('at least one operation');
  expect(() => generateSwiftSDK({ ...items(), namespace: 'bad name' })).toThrow(
    'namespace',
  );
  expect(generateSwiftSDK({ ...items(), namespace: 'Wire' })).toContain(
    'extension Wire {',
  );
});

test('streams carry their declared bounds and terminal, and the Unix transport is asked for', () => {
  const end = z.object({ type: z.literal('end'), total: z.number() });
  const stream = (more: object) =>
    generateSwiftSDK({
      services: {
        demo: {
          contract: defineContract(
            { prefix: 'demo' },
            {
              follow: {
                method: 'GET',
                path: '/',
                desc: 'Follow',
                timeout: 7000,
                stream: {
                  item: z.discriminatedUnion('type', [
                    z.object({ type: z.literal('row') }),
                    end,
                  ]),
                  ...more,
                },
              },
            },
          ),
        },
      },
    });
  const source = stream({
    framing: 'item',
    completion: 'terminal',
    terminal: end,
    maxFrameBytes: 99,
    finalLine: 'require-newline',
  });
  expect(source).toContain('-> AsyncThrowingStream<DemoFollowItem, any Error>');
  expect(source).toContain(
    '.init(maxFrameBytes: 99, envelope: false, requiresFinalNewline: true)',
  );
  expect(source).toContain(
    'isTerminal: { switch $0 { case .end: true; default: false } }',
  );
  expect(source).toContain('"GET", timeout: 7, silence: 30, repeatable: true,');
  expect(stream({ heartbeatMs: 20_000 })).toContain('silence: 60,');
  expect(() => stream({ format: 'sse' })).toThrow('demo.follow: SSE');
  expect(() => stream({ terminal: z.object({ other: z.string() }) })).toThrow(
    'demo.follow.terminal',
  );
  const plain = generateSwiftSDK({ services: { control: { contract: control } } });
  expect(plain).not.toContain('StitchUnixSocketTransport');
  expect(
    generateSwiftSDK({ services: { control: { contract: control } }, unixSocket: true }),
  ).toContain('struct StitchUnixSocketTransport: StitchTransport');
  expect(generateSwiftSDK(items())).not.toContain('StitchStreamReader');
});

test('the check of the person at the device is asked for and stands in a file of its own', () => {
  const files = generateFiles({ ...items(), ownerCheck: true, access: 'public' });
  expect(files['StitchOwnerCheck.swift']).toContain(
    'public static func pass(reason: String) async throws -> Bool',
  );
  expect(generateSwiftSDK(items())).not.toContain('LocalAuthentication');
});

test('the shapes a validator broke the first version with', () => {
  // A plain type holds every literal of its own.
  const plain = client(
    z.object({
      mode: z.union([z.enum(['a', 'b']), z.string()]),
      n: z.union([z.literal(1), z.number()]),
    }),
  );
  expect(type(plain, 'DemoReadOutput')).toContain('var mode: String\n');
  expect(type(plain, 'DemoReadOutput')).toContain('var n: Double\n');
  expect(client(z.object({ big: z.literal(1e21) }))).toContain('let big: Double');
  // A type may not take a name the client itself uses, whoever asks for it.
  const taken = z.object({ a: z.string(), b: z.string() });
  expect(() => client(taken, { types: { StitchClient: taken } })).toThrow(
    'StitchClient is taken',
  );
  expect(declared(client(z.object({ x: taken.meta({ id: 'Fine' }) })))).toContain('Fine');
  // An id that is the operation's own name is that name.
  const own = z.object({ a: z.string() }).meta({ id: 'DemoReadInput' });
  expect(declared(client(z.string(), { input: own }))).toContain('DemoReadInput');
  // Neither variant may swallow a value that carries the marks of both.
  const marked = client(
    z.array(
      z.union([
        z.object({ id: z.number(), n: z.string() }),
        z.object({ id: z.number(), u: z.string() }),
      ]),
    ),
  );
  expect(marked).toContain('if value.has("n"), !value.has("u")');
});

test('a terminal is found among the variants of the declaration another operation wrote first', () => {
  const row = z.object({ type: z.literal('row'), v: z.string() });
  const done = z.object({ type: z.literal('done') });
  const failed = z.object({ type: z.literal('failed'), why: z.string() });
  const contract = defineContract(
    { prefix: 'demo' },
    {
      last: {
        method: 'POST',
        path: '/last',
        desc: 'Last',
        output: z.object({ item: z.union([failed, done, row]) }),
      },
      follow: {
        method: 'GET',
        path: '/follow',
        desc: 'Follow',
        stream: { item: z.union([row, done, failed]), terminal: z.union([done, failed]) },
      },
    },
  );
  expect(generateSwiftSDK({ services: { demo: { contract } } })).toContain(
    'switch $0 { case .done, .failed: true; default: false }',
  );
});

test('the module of the schemas names the types that stand inside others', () => {
  const PlanLimitsSchema = z.object({
    percent: z.number(),
    resetsAt: z.string().nullable(),
  });
  const AgentSchema = z.enum(['claude', 'codex']);
  const ReceiptSchema = z.object({ ok: z.boolean() });
  const PageSchema = z.object({
    limits: PlanLimitsSchema,
    agent: AgentSchema,
    ack: ReceiptSchema,
  });
  const QuerySchema = z.object({ days: z.string().transform(Number), zone: z.string() });
  const schemas = {
    PlanLimitsSchema,
    AgentSchema,
    ReceiptSchema,
    PageSchema,
    QuerySchema,
    VERSION: 3,
    helper: () => undefined,
  };
  const input = z.object({ query: QuerySchema });
  const source = client(PageSchema, { schemas, input });
  const page = type(source, 'DemoReadOutput');
  expect(page).toContain('var limits: PlanLimits');
  expect(page).toContain('var agent: Agent');
  expect(page).toContain('var ack: DemoReadOutputAck');
  expect(type(source, 'DemoReadInput')).toContain('var query: Query');
  // Two exports of one shape are no name: an update of the package may add one at any time.
  const twice = client(PageSchema, { schemas: { ...schemas, OtherSchema: AgentSchema } });
  expect(type(twice, 'DemoReadOutput')).toContain('var agent: DemoReadOutputAgent');
  // A schema that only an input can describe has a name to pin as well.
  expect(
    declared(client(z.string(), { input, types: { UsageQuery: QuerySchema } })),
  ).toContain('UsageQuery');
});

test('a client is internal unless it is a library, and always off the main actor', () => {
  const inner = Object.values(generateFiles(items()));
  const library = Object.values(generateFiles({ ...items(), access: 'public' }));
  for (const file of inner) expect(file).not.toMatch(/^ *(nonisolated )?public /m);
  expect(library.join('\n')).toContain(
    'nonisolated public struct StitchClient: Sendable',
  );
  for (const file of [...inner, ...library])
    expect(file).not.toMatch(
      /^ *(public |private )*(struct|enum|protocol|final class|extension) /m,
    );
});

test('absent and null stay two answers, and a field is the same in an answer and in a call', () => {
  const limit = z.object({ reason: z.string(), until: z.string().nullable().optional() });
  const row = z.object({
    limit: limit.nullable().optional(),
    left: z.literal(1).nullable().optional(),
  });
  const answered = client(row);
  const answer = type(answered, 'DemoReadOutput');
  expect(answer).toContain('var limit: DemoReadOutputLimit??\n');
  expect(answer).toContain('try fields.stitchPresent(DemoReadOutputLimit?.self, .limit)');
  expect(answer).toContain(
    'stitchPromise((self.left.map { ($0.map { $0 == 1 } ?? true) } ?? true), .left, "1")',
  );
  expect(type(answered, 'DemoReadOutputLimit')).toContain('var until: String??\n');
  const sent = client(z.object({ limit }), { input: row });
  expect(type(sent, 'DemoReadInput')).toContain('var limit: Limit??\n');
  expect(type(sent, 'Limit')).toContain('var until: String??\n');
});

test('hashing can be left out of the types that cost the most to compile', () => {
  const output = z.object({ mode: z.enum(['a', 'b']), n: z.number() });
  expect(type(client(output), 'DemoReadOutput')).toContain(
    ': Codable, Hashable, Sendable {',
  );
  const lean = client(output, { hashable: false });
  expect(type(lean, 'DemoReadOutput')).toContain(': Codable, Sendable {');
  expect(type(lean, 'DemoReadOutputMode')).toContain('StitchOpenEnum');
});

test('an operation says what it refuses with, how long it takes and whether it may be repeated', () => {
  const { errors } = defineErrors({ QUOTA_EXCEEDED: { status: 429, message: 'Quota' } });
  const contract = defineContract(
    { prefix: 'demo' },
    {
      start: {
        method: 'POST',
        path: '/start',
        desc: 'Start',
        output: z.string(),
        refuses: [errors.QUOTA_EXCEEDED],
        timeout: 7000,
      },
      read: { method: 'GET', path: '/', desc: 'Read', output: z.string() },
      write: {
        method: 'POST',
        path: '/w',
        desc: 'Write',
        output: z.string(),
        idempotent: true,
      },
    },
  );
  const files = generateFiles({ services: { demo: { contract } } });
  const service = files['API+DemoService.swift'];
  expect(service).toContain('"demo.start", "POST", timeout: 7, repeatable: false)');
  expect(service).toContain('"demo.read", "GET", timeout: 30, repeatable: true)');
  expect(service).toContain('"demo.write", "POST", timeout: 30, repeatable: true)');
  expect(service).toContain('/// Refuses with QUOTA_EXCEEDED.');
  expect(files['API.swift']).toContain(
    'static let quotaExceeded: Self = "QUOTA_EXCEEDED"',
  );
  expect(files['API.swift']).toContain(
    'static let validationError: Self = "VALIDATION_ERROR"',
  );
});

/** One GET operation with `input`. */
const query = (input: z.ZodType) =>
  generateSwiftSDK({
    services: {
      demo: {
        contract: defineContract(
          { prefix: 'demo' },
          { find: { method: 'GET', path: '/', desc: 'Find', input, output: z.string() } },
        ),
      },
    },
  });

test('a query that is not an object of fields is refused, not dropped', () => {
  for (const input of [
    z.union([z.object({ a: z.string() }), z.object({ b: z.string() })]),
    z.record(z.string(), z.string()),
    z.object({ a: z.string() }).nullable(),
  ])
    expect(() => query(input)).toThrow(
      'demo.find.input: a query is an object of named fields',
    );
});

test('unions of plain types, unions inside unions and open objects keep their meaning', () => {
  const inner = z
    .union([z.object({ k: z.literal('a') }), z.object({ k: z.literal('b') })])
    .meta({ id: 'Inner' });
  const source = client(
    z.object({
      plain: z.union([z.string(), z.number(), z.null()]),
      nested: z.union([
        inner,
        z.object({ k: z.literal('c') }),
        z.object({ k: z.literal('a') }),
      ]),
      open: z.looseObject({}),
    }),
  );
  const cases = (name: string) =>
    [...type(source, name).matchAll(/^ {4}case (\w+)/gm)].map((match) => match[1]);
  expect(cases('DemoReadOutputPlain')).toEqual(['string', 'number', 'unrecognized']);
  expect(type(source, 'DemoReadOutput')).toContain('var plain: DemoReadOutputPlain?');
  expect(cases('DemoReadOutputNested')).toEqual(['a', 'b', 'c', 'unrecognized']);
  expect(type(source, 'DemoReadOutput')).toContain('var `open`: [String: StitchJSON]');
});

test('a variant is the same type where it stands alone', () => {
  const success = z
    .object({ ok: z.literal(true), v: z.string() })
    .meta({ id: 'Success' });
  const failure = z.object({ ok: z.literal(false), why: z.string() });
  const source = client(
    z.object({ last: success, all: z.array(z.union([success, failure])) }),
  );
  expect(type(source, 'Success')).toContain('init(v: String) {');
  expect(type(source, 'DemoReadOutput')).toContain('var last: Success');
});

test('names survive another alphabet, another order and another side', () => {
  const order = z
    .object({ größe: z.string(), 'date-échéance': z.string() })
    .meta({ id: 'Größe' });
  const source = client(
    z.object({ order, item: z.object({ a: z.string() }).meta({ id: 'Élément' }) }),
  );
  expect(type(source, 'Größe')).toContain('case dateÉchéance = "date-échéance"');
  expect(declared(source)).toContain('Élément');
  // A schema with a default, used on the input side alone, has the name it was given.
  const config = z.object({ a: z.string(), b: z.string().default('x') });
  const input = z.object({ config });
  const pinned = client(z.string(), { input, types: { Config: config } });
  expect(type(pinned, 'DemoReadInput')).toContain('var config: Config');
  const both = client(z.object({ config }), { input, types: { Config: config } });
  expect(type(both, 'DemoReadInput')).toContain('var config: ConfigInput');
  // Equal claims to one word are settled by the shapes.
  const one = z.object({ owner: z.object({ a: z.string() }), x: z.string() });
  const two = z.object({ owner: z.object({ b: z.string() }), y: z.string() });
  const owners = (parts: z.ZodRawShape) => type(client(z.object(parts)), 'Owner');
  const [a, b, c, d] = [
    z.object({ one }),
    z.object({ n: z.string(), ...one.shape }),
    z.object({ two }),
    z.object({ m: z.string(), ...two.shape }),
  ];
  expect(owners({ a, b, c, d })).toBe(owners({ c, d, a, b }));
});

test('names the client or another file already has are refused or shared', () => {
  const read = { method: 'POST', path: '/', desc: 'Read', output: z.string() } as const;
  const contract = defineContract({ prefix: 'demo' }, { read });
  expect(() => generateFiles({ services: { transport: { contract } } })).toThrow(
    'the client already has this property',
  );
  for (const namespace of ['Data', 'URLSession', 'StitchKit'])
    expect(() => generateFiles({ ...items(), namespace })).toThrow('namespace');
  expect(() =>
    generateFiles({
      events: {
        'a-b': defineSnapshot('/a', z.string()),
        aB: defineSnapshot('/b', z.string()),
      },
    }),
  ).toThrow('another event has the same Swift name');
  const taken = z.object({ a: z.string() });
  expect(() =>
    generateFiles({ services: { demo: { contract } }, types: { DemoService: taken } }),
  ).toThrow();
  // `job.x` and `JOB.y` are two families on paper and one file on many disks.
  const files = generateFiles({
    services: {
      demo: {
        contract: defineContract(
          { prefix: 'demo' },
          {
            'jobs.a': { ...read, path: '/a', output: z.object({ a: z.string() }) },
            'jObs.b': { ...read, path: '/b', output: z.object({ b: z.string() }) },
          },
        ),
      },
    },
  });
  const names = Object.keys(files).map((name) => name.toLowerCase());
  expect(new Set(names).size).toBe(names.length);
});

test('text of a contract cannot leave its comment or its literal', () => {
  const contract = defineContract(
    { prefix: 'demo' },
    {
      read: {
        method: 'POST',
        path: '/',
        desc: 'One\rpublic struct Two\u2028extension Three\u0000 end',
        output: z.enum(['a\u2028b', 'c']),
      },
    },
  );
  const source = generateSwiftSDK({ services: { demo: { contract } } });
  expect(source).toContain(
    '    /// One\n    /// public struct Two\n    /// extension Three end\n',
  );
  expect(source).toContain('case "a\\u{2028}b"');
});

test('what the client cannot carry is refused by operation', () => {
  const base = { method: 'POST', path: '/', desc: 'X' } as const;
  const build = (endpoint: Parameters<typeof defineContract>[1][string]) => () =>
    generateFiles({
      services: {
        demo: { contract: defineContract({ prefix: 'demo' }, { x: endpoint }) },
      },
    });
  expect(build({ ...base, multipart: { files: { f: {} } }, output: z.string() })).toThrow(
    'demo.x: multipart',
  );
  expect(build({ ...base, rawResponse: true })).toThrow('demo.x: raw responses');
  const left = z.object({ a: z.string().optional(), b: z.string() }).meta({ id: 'Left' });
  const right = (a: z.ZodType) => z.object({ a }).meta({ id: 'Right' });
  expect(type(client(left.and(right(z.string()))), 'DemoReadOutput')).toContain(
    'var a: String\n',
  );
  expect(() => client(left.and(right(z.number())))).toThrow(
    'demo.read.output.a: declared differently by both sides',
  );
});

test('a live feed gets a reader beside its items, and only a live feed does', () => {
  const files = generateFiles({ services: { control: { contract: control } } });
  expect(files['StitchLiveFeed.swift']).toContain('enum StitchLive<State: Sendable>');
  const service = files['API+ControlService.swift'] ?? '';
  expect([...service.matchAll(/func (follow\w+)\(/g)].map(([, name]) => name)).toEqual([
    'followLamps',
  ]);
  expect(service).toContain('{ self.lamps(params: params) },');
  expect(Object.keys(generateFiles(items()))).not.toContain('StitchLiveFeed.swift');
});

test('an operation with the name of the reader is refused', () => {
  const stream = liveFeedStream({
    state: z.object({ n: z.number() }),
    change: z.number(),
  });
  const contract = defineContract(
    { prefix: 'demo' },
    {
      watch: { method: 'GET', path: '/watch', desc: 'Watch', stream },
      followWatch: { method: 'GET', path: '/follow', desc: 'Other' },
    },
  );
  expect(() => generateSwiftSDK({ services: { demo: { contract } } })).toThrow(
    'followWatch',
  );
});

test('service calls name each service and refuse what a call with only a body cannot carry', () => {
  const contract = defineContract(
    { prefix: 'demo' },
    {
      list: { method: 'POST', path: '/list', desc: 'List', output: z.string() },
      read: { method: 'GET', path: '/', desc: 'Read', output: z.string() },
      remove: {
        method: 'POST',
        path: '/:id',
        desc: 'Remove',
        params: z.object({ id: z.string() }),
      },
    },
  );
  const generate = (operations: string[], serviceCalls: Record<string, string>) =>
    generateFiles({ services: { 'my-demo': { contract, operations } }, serviceCalls });
  const files = generate(['list'], { 'my-demo': 'app.demo' });
  expect(files['API.swift']).toContain('"myDemo": "app.demo"');
  expect(files['StitchServiceCalls.swift']).toContain('struct StitchServiceTransport');
  expect(generateSwiftSDK(items())).not.toContain('StitchServiceTransport');
  expect(() => generate(['list', 'read'], { 'my-demo': 'app.demo' })).toThrow(
    'my-demo.read: a service call has only a body',
  );
  expect(() => generate(['remove'], { 'my-demo': 'app.demo' })).toThrow(
    'my-demo.remove: a service call has only a body',
  );
  expect(() => generate(['list'], { other: 'app.demo' })).toThrow('serviceCalls.other');
  expect(() => generate(['list'], { 'my-demo': '' })).toThrow('expected a name');
  expect(() => generate(['list'], {})).toThrow('at least one service');
});
