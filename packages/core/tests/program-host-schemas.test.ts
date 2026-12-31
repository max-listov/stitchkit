/** The words a program and its host share: written, read strictly, and read with room for a newer one. */
import { describe, expect, test } from 'bun:test';
import {
  BroughtInputSchema,
  BroughtSchema,
  lenientProgramAnswers,
  ProgramAskSchema,
  ProgramDeclarationSchema,
  ProgramEntrySchema,
  type ProgramGrantOffer,
  picturesOf,
  placeOf,
  programGrantProblem,
  resolveConversationId,
  strictProgramAnswers,
} from '../src/entrypoints/program-host';

const PICTURE = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);
const MESSAGES = {
  kind: 'messages' as const,
  place: {
    title: 'Family',
    kind: 'group' as const,
    picture: PICTURE,
    open: { ref: 'chat-1', name: { en: 'Open Chat' } },
  },
  messages: [
    { id: 'm-1', at: 900, author: { name: 'Ann' }, text: 'See you', attachments: [] },
  ],
  actions: [],
};
const ENTRY = {
  id: 'a-1',
  at: 1_000,
  durationMs: 20,
  operation: 'chat_send',
  name: { en: 'Send', de: 'Senden' },
  reads: false,
  outcome: 'succeeded' as const,
  code: 'DONE',
  reason: 'It went out',
  caption: 'Tells the family',
  detail: 'See you',
  place: { title: 'Family', url: 'https://example.com', picture: PICTURE },
  main: { value: 3, unit: 'messages' },
  result: { kind: 'change' as const, before: 1, after: 2 },
  view: PICTURE,
  point: { x: 0.5, y: 1 },
  showable: true,
  opens: 'Open Chat',
  approval: { state: 'allowed' as const, at: 900 },
};
const offer: ProgramGrantOffer = {
  mode: 'optional',
  defaults: { permanent: true, target: 'chat', scope: 'agent', duration: 'day' },
  targets: [{ id: 'chat', label: 'Family' }],
  scopes: [{ id: 'agent', label: 'This agent' }],
  durations: [{ id: 'day', label: 'For a day' }],
  allowCustomDate: true,
};
const ASK = {
  id: 7,
  request: 'Send a message',
  place: { title: 'Family' },
  expiresAt: 5_000,
  details: [{ label: 'Text', value: 'See you' }],
  showable: true,
  decidable: true,
  deciding: false,
  signable: true,
  grant: offer,
};
const state = (entry: object = ENTRY, ask: object = ASK) => ({
  entries: [entry],
  asks: [ask],
});

describe('an answer of a program', () => {
  test('a whole one is read the same by everybody', () => {
    expect(strictProgramAnswers.state.parse(state())).toStrictEqual<unknown>(state());
    expect(lenientProgramAnswers.state.parse(state())).toStrictEqual<unknown>(state());
    expect(Object.keys(ENTRY).sort()).toEqual(
      Object.keys(ProgramEntrySchema.shape).sort(),
    );
    expect(Object.keys(ASK).sort()).toEqual(Object.keys(ProgramAskSchema.shape).sort());
  });

  test('a field nobody knows is named to the program and left out by the host', () => {
    const wrong = state({ ...ENTRY, pageTitle: 'Family' });
    expect(strictProgramAnswers.state.safeParse(wrong).error?.issues[0]).toMatchObject({
      code: 'unrecognized_keys',
      keys: ['pageTitle'],
      path: ['entries', 0],
    });
    expect(lenientProgramAnswers.state.parse(wrong)).toStrictEqual<unknown>(state());
  });

  test('every field that may be absent costs only itself when it cannot be read', () => {
    const needed = ['id', 'at', 'operation', 'outcome'];
    const optional = Object.keys(ENTRY).filter((key) => !needed.includes(key));
    expect(optional).toHaveLength(15);
    for (const key of optional) {
      const wrong = { ...ENTRY, [key]: Symbol('new') };
      expect(strictProgramAnswers.state.safeParse(state(wrong)).success).toBe(false);
      const rest = Object.fromEntries(
        Object.entries(ENTRY).filter(([name]) => name !== key),
      );
      // An older program may say `null` where it knows nothing.
      for (const told of [wrong, { ...ENTRY, [key]: null }])
        expect(lenientProgramAnswers.state.parse(state(told))).toEqual<unknown>(
          state(rest),
        );
    }
    const read = lenientProgramAnswers.state.parse(
      state({ ...ENTRY, outcome: 'paused' }),
    );
    expect(read.entries[0]?.outcome).toBe('unknown');
    for (const key of ['id', 'at', 'operation'])
      expect(
        lenientProgramAnswers.state.safeParse(state({ ...ENTRY, [key]: {} })).success,
      ).toBe(false);
  });

  test('a field that may be absent is needed by neither side', () => {
    const without = (whole: object, ...names: string[]) =>
      Object.fromEntries(Object.entries(whole).filter(([name]) => !names.includes(name)));
    const absent = (whole: object, needed: string[]) =>
      Object.keys(whole).filter((name) => !needed.includes(name));
    const inEntry = absent(ENTRY, ['id', 'at', 'operation', 'outcome']);
    const inAsk = absent(ASK, ['id', 'request']);
    expect(inAsk).toHaveLength(8);
    for (const told of [
      ...inEntry.map((name) => state(without(ENTRY, name))),
      ...inAsk.map((name) => state(ENTRY, without(ASK, name))),
      state(without(ENTRY, ...inEntry), without(ASK, ...inAsk)),
    ]) {
      expect(strictProgramAnswers.state.parse(told)).toEqual<unknown>(told);
      expect(lenientProgramAnswers.state.parse(told)).toEqual<unknown>(told);
    }
    // `null` of an older program is read as an absent field in a question too.
    for (const name of inAsk)
      expect(
        lenientProgramAnswers.state.parse(state(ENTRY, { ...ASK, [name]: null })),
      ).toEqual<unknown>(state(ENTRY, without(ASK, name)));
  });

  test('a question that cannot be shown whole is answered in the program', () => {
    for (const wrong of [
      { details: [{ label: 'Text' }] },
      { grant: { ...offer, targets: [] } },
      { grant: { ...offer, mode: 'always' } },
    ]) {
      const read = lenientProgramAnswers.state.parse(state(ENTRY, { ...ASK, ...wrong }));
      expect(read.asks[0]).toMatchObject({
        request: 'Send a message',
        decidable: false,
        signable: false,
      });
      const [key] = Object.keys(wrong);
      expect(read.asks[0]).not.toHaveProperty([String(key)]);
    }
    const plain = lenientProgramAnswers.state.parse(
      state(ENTRY, { ...ASK, details: null, grant: null }),
    );
    expect(plain.asks[0]).toMatchObject({ decidable: true, signable: true });
    const quiet = lenientProgramAnswers.state.parse(
      state(ENTRY, { ...ASK, place: 5, expiresAt: 'soon', deciding: 'yes' }),
    );
    expect(quiet.asks[0]).toEqual({
      ...ASK,
      place: undefined,
      expiresAt: undefined,
      deciding: undefined,
    });
  });

  test('what a program brought is a result too', () => {
    const entry = { ...ENTRY, result: MESSAGES };
    expect(strictProgramAnswers.state.parse(state(entry))).toStrictEqual<unknown>(
      state(entry),
    );
    expect(lenientProgramAnswers.state.parse(state(entry))).toStrictEqual<unknown>(
      state(entry),
    );
    const wrong = { ...ENTRY, result: { ...MESSAGES, sender: 'x' } };
    expect(strictProgramAnswers.state.safeParse(state(wrong)).success).toBe(false);
  });
});

describe('what a program brings', () => {
  test('is strict on its way in and loose on its way out', () => {
    expect(BroughtInputSchema.parse(MESSAGES)).toEqual(MESSAGES);
    expect(BroughtInputSchema.safeParse({ ...MESSAGES, chat: 1 }).success).toBe(false);
    expect(BroughtSchema.parse({ ...MESSAGES, chat: 1 })).toEqual(MESSAGES);
  });

  test('a voice has its wave and the words its sound is found by', () => {
    const voice = (more: object) => ({
      ...MESSAGES,
      messages: MESSAGES.messages.map((message) => ({
        ...message,
        attachments: [{ kind: 'voice' as const, actions: [], ...more }],
      })),
    });
    for (const good of [
      { waveform: [0] },
      { waveform: Array.from({ length: 400 }, (_, at) => at % 101) },
      { sound: 's' },
      { waveform: [100], sound: 's'.repeat(512) },
    ]) {
      expect(BroughtInputSchema.parse(voice(good))).toEqual(voice(good));
      expect(BroughtSchema.parse(voice(good))).toEqual(voice(good));
    }
    for (const wrong of [
      { waveform: [] },
      { waveform: Array.from({ length: 401 }, () => 1) },
      { waveform: [-1] },
      { waveform: [101] },
      { waveform: [0.5] },
      { sound: '' },
      { sound: 's'.repeat(513) },
    ])
      expect(BroughtInputSchema.safeParse(voice(wrong)).success).toBe(false);
  });

  test('names its place and every picture once', () => {
    const card = BroughtSchema.parse({
      kind: 'card',
      title: 'A page',
      picture: PICTURE,
      parts: [
        {
          kind: 'pictures',
          items: [{ picture: OTHER }, { picture: PICTURE }],
        },
      ],
      actions: [],
    });
    expect(picturesOf(card).sort()).toEqual([PICTURE, OTHER]);
    expect(placeOf(card)).toBeUndefined();
    const messages = BroughtSchema.parse(MESSAGES);
    expect(placeOf(messages)?.ref).toBe('chat-1');
    expect(picturesOf(messages)).toEqual([PICTURE]);
  });
});

describe('a permission', () => {
  const choice = { target: 'chat', scope: 'agent' };
  test('is one of those that were offered', () => {
    const now = 1_000;
    const why = (given: Parameters<typeof programGrantProblem>[1], from = offer) =>
      programGrantProblem(from, given, now);
    expect(why({ ...choice, duration: 'day' })).toBeUndefined();
    expect(why({ ...choice, expiresAt: 1_001 })).toBeUndefined();
    expect(why(undefined)).toBeUndefined();
    expect(why(undefined, { ...offer, mode: 'only' })).toContain('plain yes');
    expect(why({ ...choice, expiresAt: 1_000 })).toContain('already be over');
    expect(why({ ...choice, duration: 'year' })).toContain('duration');
    expect(why({ ...choice, target: 'all', duration: 'day' })).toContain('permission');
    expect(why({ ...choice, scope: 'all', duration: 'day' })).toContain('permission');
    expect(
      why({ ...choice, expiresAt: 2_000 }, { ...offer, allowCustomDate: false }),
    ).toContain('date');
    expect(programGrantProblem(undefined, { ...choice, duration: 'day' })).toContain(
      'No lasting permission',
    );
  });

  test('an offer whose first choice is not in it is none', () => {
    const parse = (defaults: object) =>
      ProgramAskSchema.shape.grant.safeParse({
        ...offer,
        defaults: { ...offer.defaults, ...defaults },
      }).success;
    expect(parse({})).toBe(true);
    expect(parse({ target: 'all' })).toBe(false);
    expect(parse({ duration: 'year' })).toBe(false);
    expect(parse({ expiresAt: 5 })).toBe(false);
    expect(parse({ duration: undefined, expiresAt: 5 })).toBe(true);
  });
});

test('a declaration says its contract where it has a socket, and needs none without', () => {
  const quiet = { name: 'Studio', command: ['/opt/studio'] };
  expect(ProgramDeclarationSchema.parse(quiet)).toEqual(quiet);
  const answers = { ...quiet, socket: '/run/studio.sock' };
  expect(ProgramDeclarationSchema.safeParse(answers).error?.issues[0]?.path).toEqual([
    'contract',
  ]);
  expect(ProgramDeclarationSchema.parse({ ...answers, contract: 1 }).contract).toBe(1);
  expect(ProgramDeclarationSchema.safeParse({ ...answers, contract: 2 }).success).toBe(
    false,
  );
});

describe('the conversation of a command', () => {
  test('is the one its runtime names, and none where two are named', () => {
    expect(resolveConversationId({ CLAUDE_CODE_SESSION_ID: ' talk ' })).toBe('talk');
    expect(resolveConversationId({ CODEX_THREAD_ID: 'thread' })).toBe('thread');
    expect(
      resolveConversationId({ CLAUDE_CODE_SESSION_ID: '', HOME: '/' }),
    ).toBeUndefined();
    expect(
      resolveConversationId({
        CLAUDE_CODE_SESSION_ID: 'talk',
        CODEX_THREAD_ID: 'thread',
      }),
    ).toBeUndefined();
  });

  test('is the present one of a session that has left the one in the environment', () => {
    const session = {
      provider: 'claude',
      conversation: 'new',
      conversations: [{ id: 'old' }, { id: 'new' }],
    };
    const claude = (id: string) =>
      resolveConversationId({ CLAUDE_CODE_SESSION_ID: id }, session);
    expect(claude('old')).toBe('new');
    expect(claude('new')).toBe('new');
    // Another agent, started by hand in the same terminal.
    expect(claude('other')).toBe('other');
    expect(resolveConversationId({}, session)).toBe('new');
    // A client of the host hands on what it does not know as `undefined`.
    const unknown = {
      provider: 'claude',
      conversation: undefined,
      conversations: undefined,
    };
    expect(resolveConversationId({ CLAUDE_CODE_SESSION_ID: 'old' }, unknown)).toBe('old');
    expect(
      resolveConversationId(
        { CLAUDE_CODE_SESSION_ID: 'old' },
        { ...session, conversation: null },
      ),
    ).toBe('old');
  });

  test('is of the runtime of the session where one runtime was started by another', () => {
    const both = { CLAUDE_CODE_SESSION_ID: 'talk', CODEX_THREAD_ID: 'thread' };
    expect(resolveConversationId(both, { provider: 'codex' })).toBe('thread');
    expect(resolveConversationId(both, { provider: 'claude' })).toBe('talk');
    expect(
      resolveConversationId(both, { provider: 'another', conversation: 'x' }),
    ).toBeUndefined();
  });
});

test('permissions are read all or not at all, and that is not the same as none told', () => {
  const held = { id: 1, name: 'Read Chat', scope: 'session', expiresAt: null };
  const whole = { ...held, id: 2, place: { title: 'Family' }, scopeLabel: 'Storefront' };
  const lenient = (told: object) =>
    lenientProgramAnswers.state.parse({ ...state(), ...told });
  const read = (permissions: unknown) => lenient({ permissions }).permissions;
  expect(read([held, whole])).toEqual<unknown>([held, whole]);
  expect(read([])).toEqual([]);
  expect(lenient({})).not.toHaveProperty('permissions');
  for (const wrong of [
    { ...held, scope: 'planet' },
    { ...held, expiresAt: undefined },
    { ...held, name: 5 },
    // Without its place it would read as allowed everywhere.
    { ...held, place: 'Family' },
    { ...held, place: { title: 5 } },
    'all',
  ])
    expect(read([whole, wrong])).toBeNull();
  for (const wrong of [null, 'all', {}, 5]) expect(read(wrong)).toBeNull();
  // What is only words about it costs nothing, and an older program may say `null` for what is absent.
  expect(read([{ ...held, place: null, scopeLabel: 5 }])).toEqual<unknown>([held]);
  const named = { title: 'Family', url: null, picture: 'new' };
  expect(read([{ ...held, place: named }])).toEqual<unknown>([
    { ...held, place: { title: 'Family' } },
  ]);
  const strict = (permissions: unknown) =>
    strictProgramAnswers.state.safeParse({ ...state(), permissions }).success;
  expect(strict([held])).toBe(true);
  expect(strict([{ ...held, expiresAt: undefined }])).toBe(false);
  expect(strict([{ ...held, until: 5 }])).toBe(false);
});
