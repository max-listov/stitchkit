/** What a program answers its host: over a real Unix socket, with the caller the kernel names. */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { z } from 'zod';
import { AppError, createClients, defineContract } from '../src/entrypoints';
import { serveNode } from '../src/entrypoints/node';
import {
  createProgramHost,
  type ProgramAnswer,
  type ProgramDecision,
  ProgramEntrySchema,
  type ProgramGrantOffer,
  type ProgramHostConfig,
  ProgramListInputSchema,
  type ProgramOpenAsk,
  type ProgramOwner,
  type ProgramPermission,
  programActivityEndpoints,
  programAskEndpoints,
  programPermissionEndpoints,
} from '../src/entrypoints/program-host';
import {
  createHandler,
  createUnixClientTransport,
  generateSwiftSDK,
  implement,
} from '../src/entrypoints/server';
import type { createMacosOwnerAsks } from '../src/entrypoints/service-host/macos';
import { unixPeers } from '../src/server/unix-peer-ingress';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const PICTURE = 'a'.repeat(64);
const SOUND = { mediaType: 'audio/ogg', base64: 'T2dnUw==' };
const PROOF = {
  ask: '3f0f6f0e-6a3f-4b52-9d0c-2f1f1c0f7a11',
  keyId: 'b'.repeat(64),
  signature: `${'A'.repeat(86)}==`,
};
const CHALLENGE = {
  ask: PROOF.ask,
  challenge: 'AAAA',
  expiresAt: '2030-01-01T00:00:00.000Z',
};
const offer: ProgramGrantOffer = {
  mode: 'optional',
  defaults: { permanent: false, target: 'chat', scope: 'agent', duration: 'day' },
  targets: [{ id: 'chat', label: 'Family' }],
  scopes: [{ id: 'agent', label: 'This agent' }],
  durations: [{ id: 'day', label: 'For a day' }],
  allowCustomDate: true,
};
const ENTRY = { id: 1, at: 1000, operation: 'chat_send', outcome: 'succeeded' as const };

/** This process, as the kernel names it to the service. */
const ME = expect.objectContaining({ pid: process.pid, uid: process.getuid?.() });
const YES = (content: unknown, more: object = {}) => ({
  allow: true as const,
  caller: ME,
  confirmedBy: { how: 'computer' as const },
  content,
  ...more,
});

/** The fields and filters an app of the program reads besides. */
const OwnEntrySchema = ProgramEntrySchema.extend({ client: ProgramWord() });
const OwnListSchema = ProgramListInputSchema.extend({
  search: ProgramWord().optional(),
});
function ProgramWord() {
  return ProgramEntrySchema.shape.operation;
}
type OwnEntry = z.output<typeof OwnEntrySchema>;
type OwnList = z.output<typeof OwnListSchema>;

const activity = defineContract(
  { prefix: 'activity' },
  programActivityEndpoints({ entry: OwnEntrySchema, list: OwnListSchema }),
);
const ask = defineContract({ prefix: 'access/ask' }, programAskEndpoints);
const permission = defineContract(
  { prefix: 'access/permission' },
  programPermissionEndpoints,
);

/** An owner who answers when the test says so. */
function person(hasPhone = true) {
  const standing = new Map<
    string,
    { end: PromiseWithResolvers<ProgramDecision>; question: unknown }
  >();
  const listeners = new Set<() => void>();
  const tell = () => {
    for (const listener of [...listeners]) listener();
  };
  async function wait(
    { key, ...question }: { key: string },
    signal: AbortSignal,
  ): Promise<ProgramDecision> {
    if (standing.has(key)) return 'already-asked';
    const end = Promise.withResolvers<ProgramDecision>();
    signal.addEventListener('abort', () => end.resolve('withdrawn'), { once: true });
    standing.set(key, { end, question });
    tell();
    try {
      return await end.promise;
    } finally {
      standing.delete(key);
      tell();
    }
  }
  const owner: ProgramOwner = {
    ask: (question, { signal }) => wait(question, signal),
    isAsking: (key) => standing.has(key),
    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    ...(hasPhone && {
      phone: {
        challenge: () => CHALLENGE,
        confirm: async (_question, proof) =>
          proof.keyId === PROOF.keyId ? ('confirmed' as const) : ('refused' as const),
      },
    }),
  };
  /** What the owner is asked now, once somebody asks. */
  async function asked(key: string) {
    while (!standing.has(key)) await Bun.sleep(1);
    return standing.get(key)?.question;
  }
  return {
    owner,
    asked,
    listeners,
    async says(key: string, decision: ProgramDecision) {
      await asked(key);
      standing.get(key)?.end.resolve(decision);
    },
  };
}

function program(
  change: Partial<ProgramHostConfig<OwnEntry, OwnList>> = {},
  phone = true,
) {
  const entries: OwnEntry[] = [{ ...ENTRY, client: 'agent-1' }];
  const asks: ProgramOpenAsk[] = [
    { id: 7, conversations: ['talk'], request: 'Send a message', grant: offer },
  ];
  const taken: { id: unknown; answer: ProgramAnswer }[] = [];
  const pages: OwnList[] = [];
  const human = person(phone);
  const host = createProgramHost<OwnEntry, OwnList>({
    entries: (conversation) => (conversation === 'talk' ? entries : []),
    list(input) {
      pages.push(input);
      return { entries, nextBefore: 1 };
    },
    asks: {
      open: () => asks,
      show: (id) => asks.some((one) => one.id === id),
      decide: {
        owner: human.owner,
        question: ({ request }, grant) => ({
          reason: grant ? `${request} until ${grant.duration}` : request,
          content: { request, grant: grant ?? null },
        }),
        take(id, answer) {
          const at = asks.findIndex((one) => one.id === id);
          if (at < 0) return false;
          asks.splice(at, 1);
          taken.push({ id, answer });
          return true;
        },
      },
    },
    picture: (sha256) =>
      sha256 === PICTURE ? { mediaType: 'image/png', base64: 'AAAA' } : undefined,
    sound: (ref) => (ref === 'voice-1' ? SOUND : undefined),
    show: (id) => id === 1,
    open: (ref) => ref === 'chat-1',
    ...change,
  });
  cleanups.push(() => host.close());
  const services = [
    implement(activity, host.handlers.activity),
    implement(ask, host.handlers.asks),
    implement(permission, host.handlers.permissions),
  ];
  return { host, services, entries, asks, taken, pages, human };
}

async function served(...given: Parameters<typeof program>) {
  const one = program(...given);
  const folder = mkdtempSync(join(tmpdir(), 'sk-host-'));
  cleanups.push(() => rmSync(folder, { recursive: true, force: true }));
  const unix = join(folder, 'owner.sock');
  const server = await serveNode({ unix, services: one.services });
  cleanups.push(() => server.shutdown());
  const transport = createUnixClientTransport({ socketPath: unix });
  cleanups.push(() => transport.close());
  const client = createClients(
    { activity, ask, permission },
    { baseUrl: 'http://program', fetch: transport.fetch },
  );
  return { ...one, unix, client };
}

describe('what agents do', () => {
  test('a conversation is told whole, first and after each change', async () => {
    const { client, host, entries, asks } = await served();
    const seen: unknown[] = [];
    for await (const item of await client.activity.follow({ conversation: 'talk' })) {
      seen.push(item.kind === 'snapshot' ? item.state : item.change);
      if (seen.length === 2) break;
      // Nothing is new yet, so nobody hears of it.
      host.changed();
      entries.unshift({ ...ENTRY, id: 2, client: 'agent-1' });
      asks.length = 0;
      host.changed();
    }
    expect(seen).toEqual([
      {
        entries: [{ ...ENTRY, client: 'agent-1' }],
        asks: [
          {
            id: 7,
            request: 'Send a message',
            grant: offer,
            showable: true,
            decidable: true,
            deciding: false,
            signable: true,
          },
        ],
      },
      {
        entries: [
          { ...ENTRY, id: 2, client: 'agent-1' },
          { ...ENTRY, client: 'agent-1' },
        ],
        asks: [],
      },
    ]);
  });
});

describe('what is asked for', () => {
  test('a list takes the fields of the program and a page of fifty', async () => {
    const { client, pages } = await served();
    const page = await client.activity.list({ conversation: 'talk', search: 'family' });
    expect(page).toEqual({ entries: [{ ...ENTRY, client: 'agent-1' }], nextBefore: 1 });
    expect(pages).toEqual([{ conversation: 'talk', search: 'family', limit: 50 }]);
  });

  test('a picture, a place and a question are found, or said to be gone', async () => {
    const { client } = await served();
    expect(await client.activity.picture({ sha256: PICTURE })).toEqual({
      mediaType: 'image/png',
      base64: 'AAAA',
    });
    expect(client.activity.picture({ sha256: 'c'.repeat(64) })).rejects.toMatchObject({
      code: 'PROGRAM_PICTURE_GONE',
      status: 404,
    });
    expect(await client.activity.show({ id: 1 })).toEqual({ shown: true });
    expect(await client.activity.show({ id: 2 })).toEqual({ shown: false });
    expect(await client.activity.open({ ref: 'chat-1' })).toEqual({ shown: true });
    expect(await client.ask.show({ id: 7 })).toEqual({ shown: true });
    expect(await client.ask.show({ id: 8 })).toEqual({ shown: false });
  });

  test('a sound is given whole up to 8 MiB, and not beyond', async () => {
    const sizes = new Map([
      ['whole', 8 * 1024 * 1024],
      ['longer', 8 * 1024 * 1024 + 2],
    ]);
    const { client } = await served({
      sound(ref) {
        const size = sizes.get(ref);
        if (ref === 'broken') throw new Error('Telegram does not answer');
        return size === undefined
          ? undefined
          : { mediaType: 'audio/ogg', base64: Buffer.alloc(size, 7).toString('base64') };
      },
    });
    const whole = await client.activity.sound({ ref: 'whole' });
    expect(whole.mediaType).toBe('audio/ogg');
    expect(
      Buffer.from(whole.base64, 'base64').equals(Buffer.alloc(8 * 1024 * 1024, 7)),
    ).toBe(true);
    expect(client.activity.sound({ ref: 'gone' })).rejects.toMatchObject({
      code: 'PROGRAM_SOUND_GONE',
      status: 404,
    });
    // What went wrong in the program is not a sound that is gone.
    for (const ref of ['longer', 'broken'])
      expect(client.activity.sound({ ref })).rejects.toMatchObject({ status: 500 });
  });

  test('a program without sounds says that it is gone', async () => {
    const { client } = await served({ sound: undefined });
    expect(client.activity.sound({ ref: 'voice-1' })).rejects.toMatchObject({
      code: 'PROGRAM_SOUND_GONE',
    });
  });

  test('a person who leaves ends the fetching of the sound', async () => {
    const started = Promise.withResolvers<void>();
    const ended = Promise.withResolvers<string>();
    const { client } = await served({
      sound(ref, { signal }) {
        signal?.addEventListener('abort', () => ended.resolve(ref), { once: true });
        started.resolve();
        return ended.promise.then(() => undefined);
      },
    });
    const reader = new AbortController();
    const asked = client.activity.sound.withOptions(
      { ref: 'voice-1' },
      { signal: reader.signal },
    );
    asked.catch(() => undefined);
    await started.promise;
    reader.abort();
    expect(await ended.promise).toBe('voice-1');
    expect(asked).rejects.toThrow();
  });

  test('a program without places and questions says that nothing was shown', async () => {
    const { client } = await served({
      picture: undefined,
      show: undefined,
      open: undefined,
      asks: undefined,
    });
    expect(await client.activity.show({ id: 1 })).toEqual({ shown: false });
    expect(await client.activity.open({ ref: 'chat-1' })).toEqual({ shown: false });
    expect(await client.ask.show({ id: 7 })).toEqual({ shown: false });
    expect(await client.ask.decide({ id: 7, allow: true })).toEqual({ asked: false });
  });
});

describe('who may ask', () => {
  test.each([
    ['nobody knows who calls', undefined],
    ['another user calls', 1],
  ])('every operation is refused where %s', async (_, by) => {
    const { services, taken } = program();
    const handler = createHandler({ services });
    const calls: [string, string, unknown?][] = [
      ['GET', '/activity/follow?conversation=talk'],
      ['GET', '/activity/waiting'],
      ['POST', '/activity/list', {}],
      ['POST', '/activity/picture', { sha256: PICTURE }],
      ['POST', '/activity/sound', { ref: 'voice-1' }],
      ['POST', '/activity/show', { id: 1 }],
      ['POST', '/activity/open', { ref: 'chat-1' }],
      ['POST', '/access/ask/show', { id: 7 }],
      ['POST', '/access/ask/decide', { id: 7, allow: false }],
      ['POST', '/access/ask/challenge', { id: 7 }],
      ['POST', '/access/permission/revoke', { id: 'p-1' }],
    ];
    for (const [method, path, body] of calls) {
      const request = new Request(`http://program${path}`, {
        method,
        ...(body !== undefined && {
          body: JSON.stringify(body),
          headers: { 'content-type': 'application/json' },
        }),
      });
      if (by !== undefined)
        unixPeers.attach(request, {
          pid: 1,
          uid: (process.getuid?.() ?? 0) + by,
          pidVersion: null,
          executable: null,
          name: null,
        });
      const answer = await handler(request);
      expect([path, answer.status]).toEqual([path, 403]);
      expect(await answer.text()).toContain('PROGRAM_CALLER_REFUSED');
    }
    expect(taken).toEqual([]);
  });
});

describe('the answer of a person', () => {
  test('a no is taken at once, and the question is gone', async () => {
    const { client, taken } = await served();
    expect(await client.ask.decide({ id: 7, allow: false })).toEqual({ asked: true });
    expect(taken).toEqual([{ id: 7, answer: { allow: false, caller: ME } }]);
    expect(await client.ask.decide({ id: 7, allow: false })).toEqual({ asked: false });
  });

  test('a yes counts once the owner has confirmed it, and the grant is named to them', async () => {
    const { client, taken, human } = await served();
    const grant = { target: 'chat', scope: 'agent', duration: 'day' };
    const answer = client.ask.decide({ id: 7, allow: true, grant });
    expect(await human.asked('7')).toEqual({ reason: 'Send a message until day' });
    expect(taken).toEqual([]);
    await human.says('7', 'confirmed');
    expect(await answer).toEqual({ asked: true, decision: 'confirmed' });
    expect(taken).toEqual([
      { id: 7, answer: YES({ request: 'Send a message', grant }, { grant }) },
    ]);
  });

  test.each(['declined', 'expired', 'already-asked'] as const)(
    'nothing is allowed when the owner %s',
    async (decision) => {
      const { client, taken, human } = await served();
      const answer = client.ask.decide({ id: 7, allow: true });
      await human.says('7', decision);
      expect(await answer).toEqual({ asked: true, decision });
      expect(taken).toEqual([]);
    },
  );

  test('a question that changed while the owner looked allows nothing', async () => {
    const { client, taken, human, asks } = await served();
    const answer = client.ask.decide({ id: 7, allow: true });
    await human.asked('7');
    asks[0] = { id: 7, conversations: ['talk'], request: 'Send everything' };
    await human.says('7', 'confirmed');
    expect(await answer).toEqual({ asked: true, decision: 'changed' });
    expect(taken).toEqual([]);
  });

  test('a grant that is no longer offered allows nothing', async () => {
    const { client, taken, human, asks } = await served();
    const grant = { target: 'chat', scope: 'agent', duration: 'day' };
    const answer = client.ask.decide({ id: 7, allow: true, grant });
    await human.asked('7');
    asks[0] = { id: 7, conversations: ['talk'], request: 'Send a message' };
    await human.says('7', 'confirmed');
    expect(await answer).toEqual({ asked: true, decision: 'changed' });
    expect(taken).toEqual([]);
  });

  test('a question that is gone takes back what the owner is asked', async () => {
    const { client, host, human, asks } = await served();
    const answer = client.ask.decide({ id: 7, allow: true });
    await human.asked('7');
    asks.length = 0;
    host.changed();
    expect(await answer).toEqual({ asked: true, decision: 'withdrawn' });
  });

  test('a caller that leaves takes the question back', async () => {
    const { client, human } = await served();
    const leaves = new AbortController();
    const answer = client.ask.decide.withOptions(
      { id: 7, allow: true },
      { signal: leaves.signal },
    );
    await human.asked('7');
    leaves.abort();
    expect(answer).rejects.toThrow();
    while (human.owner.isAsking('7')) await Bun.sleep(1);
  });

  test('a phone signs this one time, and a bad signature allows nothing', async () => {
    const { client, taken } = await served();
    expect(await client.ask.challenge({ id: 7 })).toEqual(CHALLENGE);
    const bad = { ...PROOF, keyId: 'c'.repeat(64) };
    expect(await client.ask.decide({ id: 7, allow: true, proof: bad })).toEqual({
      asked: true,
      decision: 'refused',
    });
    expect(taken).toEqual([]);
    expect(await client.ask.decide({ id: 7, allow: true, proof: PROOF })).toEqual({
      asked: true,
      decision: 'confirmed',
    });
    expect(taken).toEqual([
      {
        id: 7,
        answer: YES(
          { request: 'Send a message', grant: null },
          { confirmedBy: { how: 'phone', keyId: PROOF.keyId } },
        ),
      },
    ]);
  });

  test('a phone never answers where it may not', async () => {
    const { client, asks, taken } = await served();
    asks[0] = {
      id: 7,
      conversations: ['talk'],
      request: 'Send for a day',
      grant: { ...offer, mode: 'only' },
    };
    expect(client.ask.challenge({ id: 7 })).rejects.toMatchObject({
      code: 'PROGRAM_ASK_NOT_SIGNABLE',
    });
    // A plain yes, signed or not, does not say what is allowed and for how long.
    for (const proof of [PROOF, undefined])
      expect(
        client.ask.decide({ id: 7, allow: true, ...(proof && { proof }) }),
      ).rejects.toMatchObject({ code: 'PROGRAM_GRANT_REFUSED', status: 422 });
    expect(client.ask.challenge({ id: 8 })).rejects.toMatchObject({ status: 409 });
    expect(taken).toEqual([]);
  });

  test('without a phone at the owner a signature is worth nothing', async () => {
    const { client, taken } = await served({}, false);
    expect(client.ask.challenge({ id: 7 })).rejects.toMatchObject({ status: 409 });
    expect(await client.ask.decide({ id: 7, allow: true, proof: PROOF })).toEqual({
      asked: true,
      decision: 'refused',
    });
    expect(taken).toEqual([]);
  });

  test('a signature with a grant, and a no with either, are refused as input', async () => {
    const { client } = await served();
    const grant = { target: 'chat', scope: 'agent', duration: 'day' };
    for (const wrong of [
      { allow: true, proof: PROOF, grant },
      { allow: false, proof: PROOF },
      { allow: false, grant },
    ])
      expect(client.ask.decide({ id: 7, ...wrong })).rejects.toMatchObject({
        status: 400,
      });
  });

  test('a question that is answered in the program only is left to it', async () => {
    const { client, asks, taken } = await served();
    asks[0] = {
      id: 7,
      conversations: ['talk'],
      request: 'Pay',
      decidable: false,
    };
    for (const allow of [true, false])
      expect(await client.ask.decide({ id: 7, allow })).toEqual({ asked: false });
    expect(taken).toEqual([]);
  });
});

describe('the questions of every conversation', () => {
  test('a reader hears of each, and of none whose conversation is not known', async () => {
    const { client, host, asks } = await served();
    const states: unknown[] = [];
    for await (const item of await client.activity.waiting()) {
      states.push(item.kind === 'snapshot' ? item.state : item.change);
      if (states.length === 2) break;
      asks.push(
        { id: 8, conversations: [], request: 'Read' },
        { id: 9, conversations: ['other', 'talk'], request: 'Pay' },
      );
      host.changed();
    }
    const first = { conversation: 'talk', request: 'Send a message' };
    expect(states).toEqual([
      { waiting: [first] },
      {
        waiting: [
          first,
          { conversation: 'other', request: 'Pay' },
          { conversation: 'talk', request: 'Pay' },
        ],
      },
    ]);
  });

  test('a question says that its owner is asked, and the owner is let go at the end', async () => {
    const { client, host, human } = await served();
    const flags: unknown[] = [];
    let answer: Promise<unknown> | undefined;
    for await (const item of await client.activity.follow({ conversation: 'talk' })) {
      const state = item.kind === 'snapshot' ? item.state : item.change;
      flags.push(state.asks[0]?.deciding);
      if (flags.length === 1) answer = client.ask.decide({ id: 7, allow: true });
      if (flags.length === 2) await human.says('7', 'declined');
      if (flags.length === 3) break;
    }
    expect(flags).toEqual([false, true, false]);
    await answer;
    host.close();
    expect(human.listeners.size).toBe(0);
  });
});

test('the owner of the Mac host is one that a program can give', () => {
  const given = (owner: ReturnType<typeof createMacosOwnerAsks>): ProgramOwner => owner;
  expect(given).toBeFunction();
});

test('the app of a program gets a Swift client of the same contract, beside operations of its own', async () => {
  const own = defineContract(
    { prefix: 'activity' },
    {
      watch: {
        method: 'GET',
        path: '/watch',
        desc: 'Everything, for the app of the program',
        output: OwnListSchema,
      },
    },
  );
  const { services } = program();
  const handler = createHandler({
    services: [...services, implement(own, { watch: () => ({ search: 'all' }) })],
  });
  const answer = await handler(new Request('http://program/activity/watch'));
  expect(await answer.json()).toEqual({ search: 'all' });
  const swift = Object.values(
    generateSwiftSDK({
      services: {
        activity: { contract: activity },
        ask: { contract: ask },
        permission: { contract: permission },
        own: { contract: own },
      },
    }),
  ).join('\n');
  for (const said of [
    '/activity/follow',
    '/access/ask/decide',
    'client: String',
    'search',
  ])
    expect(swift).toContain(said);
});

test('what is allowed already is told with the conversation, and taken back by its name', async () => {
  const always: ProgramPermission = {
    id: 'p-1',
    name: { en: 'Read Chat' },
    place: { title: 'Family', picture: PICTURE },
    scope: 'project',
    scopeLabel: 'Storefront',
    expiresAt: null,
  };
  const held = [always];
  const callers: unknown[] = [];
  const { client, host } = await served({
    permissions: {
      of: ({ project }) => (project === 'storefront' ? held : []),
      revoke(id, caller) {
        callers.push(caller);
        const at = held.findIndex((one) => one.id === id);
        if (at < 0) return false;
        held.splice(at, 1);
        host.changed();
        return true;
      },
    },
  });
  const told: unknown[] = [];
  const whose = { conversation: 'talk', project: 'storefront' };
  for await (const item of await client.activity.follow(whose)) {
    const state = item.kind === 'snapshot' ? item.state : item.change;
    told.push(state.permissions);
    if (told.length === 2) break;
    expect(await client.permission.revoke({ id: 'p-1' })).toEqual({ revoked: true });
  }
  expect(told).toEqual([[always], []]);
  expect(await client.permission.revoke({ id: 'p-1' })).toEqual({ revoked: false });
  expect(callers).toEqual([ME, ME]);
});

test('a permission for more than a conversation is found by whose the conversation is', async () => {
  const asked: unknown[] = [];
  const { client } = await served({
    permissions: {
      of(whose) {
        asked.push(whose);
        const name = whose.project ?? 'nobody';
        return [{ id: name, name, scope: 'project', expiresAt: null }];
      },
      revoke: () => false,
    },
  });
  const whose = { machine: 'desk', session: 's-1', project: 'storefront' };
  const first = async (input: { conversation: string; project?: string }) => {
    for await (const item of await client.activity.follow(input))
      return item.kind === 'snapshot' && item.state.permissions?.map(({ id }) => id);
  };
  // Two readers of one conversation at once, of whom one does not say whose it is.
  expect(
    await Promise.all([
      first({ conversation: 'talk', ...whose }),
      first({ conversation: 'talk' }),
    ]),
  ).toEqual([['storefront'], ['nobody']]);
  expect(asked).toContainEqual({ conversation: 'talk', ...whose });
  expect(asked).toContainEqual({ conversation: 'talk' });
});

test('a program that keeps no permissions tells of none, and has none to take back', async () => {
  const { client } = await served();
  for await (const item of await client.activity.follow({ conversation: 'talk' })) {
    expect(item.kind === 'snapshot' && item.state).not.toHaveProperty('permissions');
    break;
  }
  expect(await client.permission.revoke({ id: 'p-1' })).toEqual({ revoked: false });
});

test('a choice the program refuses is told to the caller before the owner is asked', async () => {
  const human = person();
  const { client } = await served({
    asks: {
      open: () => [{ id: 7, conversations: ['talk'], request: 'Send', grant: offer }],
      decide: {
        owner: human.owner,
        question: () => {
          throw new AppError('CHAT_GONE', { status: 409, message: 'The chat is gone' });
        },
        take: () => true,
      },
    },
  });
  expect(client.ask.decide({ id: 7, allow: true })).rejects.toMatchObject({
    code: 'CHAT_GONE',
  });
  expect(human.owner.isAsking('7')).toBe(false);
});
