import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { z } from 'zod';
import { runSqliteMigrations, type SqliteDatabase } from '../src/entrypoints/application';
import { defineContract } from '../src/entrypoints/contract';
import { createClient } from '../src/entrypoints/index';
import { liveFeedStream } from '../src/entrypoints/live';
import {
  type AccessClients,
  createActivityJournal,
  createLocalAccessStore,
  createLocalClientStore,
  LOCAL_SERVICE_MIGRATIONS,
  type LocalAccessStoreConfig,
} from '../src/entrypoints/local-service';
import {
  type AccessWant,
  accessErrors,
  defineAccess,
} from '../src/entrypoints/local-service/contract';
import { createHandler, implement } from '../src/entrypoints/server';
import {
  codeOf,
  handClock,
  localServiceDatabase,
} from './support/local-service-database';
import { sqliteScratchDir } from './support/sqlite-scratch';

const WhereSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('device'), device: z.string() }),
  z.strictObject({ kind: z.literal('devices') }),
  z.strictObject({ kind: z.literal('home') }),
]);
type Where = z.infer<typeof WhereSchema>;

const ABILITIES = {
  camera: { title: 'Camera', actions: { watch: { words: 'watch' } } },
  light: { title: 'Light', actions: { set: { words: 'change the light' } } },
  state: {
    title: 'State',
    actions: { see: { words: 'see the state', uncounted: true } },
  },
  rules: { title: 'Rules', actions: { edit: { words: 'change the rules' } } },
} as const;
const home = defineAccess({
  where: WhereSchema,
  abilities: ABILITIES,
  fits: ({ where, ability }) => (ability === 'rules') === (where.kind === 'home'),
});

const on = (device: string): Where => ({ kind: 'device', device });
const watchOf = (device: string) =>
  ({ where: on(device), ability: 'camera', action: 'watch' }) as const;
const lightOf = (device: string) =>
  ({ where: on(device), ability: 'light', action: 'set' }) as const;
const ALWAYS = { once: false, until: null };
const ONCE = { once: true, until: null };

const opened: { close(): void }[] = [];
afterEach(() => {
  for (const one of opened.splice(0)) one.close();
});

type Config = LocalAccessStoreConfig<Where, typeof ABILITIES>;
function setup(options: Partial<Config> = {}) {
  const db = options.db ?? localServiceDatabase();
  const clock = handClock();
  const now = options.now ?? clock.now;
  const clients = createLocalClientStore({
    db,
    policySchema: z.object({ machine: z.string().nullable() }),
    defaults: { machine: null },
    widens: () => false,
    keyPrefix: 'home_',
    now,
  });
  const journal = createActivityJournal({ db, now });
  const holders: AccessClients = {
    find: (id) => {
      const client = clients.list().find((one) => one.id === id);
      return client && { machineId: client.policy.machine };
    },
    onChange: clients.onChange,
  };
  const access = createLocalAccessStore({
    access: home,
    clients: holders,
    journal,
    now,
    ...options,
    db,
  });
  opened.push(access);
  const program = (name: string, machine: string | null = null): string => {
    const { client } = clients.connect({ name });
    clients.setPolicy(client.id, { machine });
    return client.id;
  };
  return { db, clock, clients, journal, access, program };
}

/** A camera that gives a picture when it is told to, and says whether somebody still looks. */
function camera() {
  const waiting: ((picture: IteratorResult<string>) => void)[] = [];
  const state = { isWatched: false };
  const source: AsyncIterable<string> = {
    [Symbol.asyncIterator]() {
      state.isWatched = true;
      return {
        next: () => new Promise((resolve) => waiting.push(resolve)),
        async return() {
          state.isWatched = false;
          return { done: true, value: undefined };
        },
      };
    },
  };
  return {
    source,
    state,
    show: (picture: string) => waiting.shift()?.({ done: false, value: picture }),
    stop: () => waiting.shift()?.({ done: true, value: undefined }),
  };
}

describe('a right', () => {
  test('what nobody gave is closed, and a right opens exactly its own', () => {
    const { access, program } = setup();
    const player = program('Player');
    expect(codeOf(() => access.use(player, watchOf('desk')))).toBe('ACCESS_REQUIRED');
    access.allow(player, { wants: [watchOf('desk')], ...ALWAYS });
    expect(access.use(player, watchOf('desk')).grant).toMatchObject(watchOf('desk'));
    expect(codeOf(() => access.use(player, watchOf('door')))).toBe('ACCESS_REQUIRED');
    expect(codeOf(() => access.use(player, lightOf('desk')))).toBe('ACCESS_REQUIRED');
    expect(codeOf(() => access.use(program('Other'), watchOf('desk')))).toBe(
      'ACCESS_REQUIRED',
    );
  });

  test('the order of the keys of a place does not make another place', () => {
    const { access, program } = setup();
    const player = program('Player');
    access.allow(player, { wants: [watchOf('desk')], ...ALWAYS });
    const turned = { device: 'desk', kind: 'device' } as const;
    expect(access.find(player, { ...watchOf('desk'), where: turned })).toBeDefined();
  });

  test('a new ability is one more line of the declaration, over the same database', () => {
    const before = setup();
    const tv = before.program('TV');
    before.access.allow(tv, { wants: [watchOf('desk')], ...ALWAYS });
    const next = defineAccess({
      where: WhereSchema,
      abilities: {
        ...ABILITIES,
        buzzer: { title: 'Buzzer', actions: { beep: { words: 'beep' } } },
      },
    });
    const { journal } = before;
    const access = createLocalAccessStore({
      db: before.db,
      access: next,
      clients: {
        find: () => ({ machineId: null }),
        onChange: () => () => undefined,
      },
      journal,
      now: before.clock.now,
    });
    opened.push(access);
    const beep = { where: on('board'), ability: 'buzzer', action: 'beep' } as const;
    const request = access.ask(tv, { wants: [beep], reason: 'To say that it is on' });
    access.accept(request?.id ?? '', ALWAYS);
    for (let time = 0; time < 10; time += 1) {
      const use = access.use(tv, beep);
      const entry = journal.begin({
        operation: 'sound.beep',
        kind: 'change',
        grantId: use.grant.id,
      });
      journal.finish(entry, { outcome: 'succeeded' });
      use.end({ spent: true });
      before.clock.pass(60_000);
    }
    const beeps = access.state(tv).grants.find(({ ability }) => ability === 'buzzer');
    expect(beeps?.used?.lastDay).toBe(10);
    expect(beeps?.used?.lastDay).toBe(
      journal.list({ grantId: beeps?.id ?? '', since: 0 }).total,
    );
    expect(access.find(tv, watchOf('desk'))).toBeDefined();
  });

  test('a right whose time is over opens nothing, and the longest one is taken first', () => {
    const { access, clock, program } = setup();
    const player = program('Player');
    const until = clock.now() + 1_000;
    access.allow(player, { wants: [watchOf('desk')], once: false, until });
    expect(access.find(player, watchOf('desk'))?.until).toBe(until);
    clock.pass(1_000);
    expect(codeOf(() => access.use(player, watchOf('desk')))).toBe('ACCESS_REQUIRED');
    expect(access.state(player).grants).toEqual([]);
    expect(
      codeOf(() =>
        access.allow(player, { wants: [watchOf('desk')], once: false, until }),
      ),
    ).toBe('ACCESS_TERM_PAST');
  });

  test('covers decides whether a wider place holds in a narrower one', () => {
    const { access, program } = setup({
      covers: (given, wanted) =>
        given.where.kind === 'devices'
          ? wanted.where.kind === 'device' && wanted.where.device !== 'guard'
          : JSON.stringify(given.where) === JSON.stringify(wanted.where),
    });
    const player = program('Player');
    const all = {
      where: { kind: 'devices' },
      ability: 'camera',
      action: 'watch',
    } as const;
    access.allow(player, { wants: [all], ...ALWAYS });
    expect(access.find(player, watchOf('desk'))?.where).toEqual({ kind: 'devices' });
    expect(access.find(player, watchOf('guard'))).toBeUndefined();
    expect(access.find(player, lightOf('desk'))).toBeUndefined();
  });

  test('a program on another machine never does more than the machine', () => {
    const { access, clients, program } = setup();
    const machine = program('Laptop');
    const remote = program('Player on Laptop', machine);
    const [own] = access.allow(remote, { wants: [watchOf('desk')], ...ALWAYS });
    expect(codeOf(() => access.use(remote, watchOf('desk')))).toBe('ACCESS_OVER_MACHINE');
    expect(access.state(remote).grants).toMatchObject([{ id: own?.id, open: false }]);
    const [limit] = access.allow(machine, { wants: [watchOf('desk')], ...ALWAYS });
    expect(access.state(remote).grants).toMatchObject([{ id: own?.id, open: true }]);
    const use = access.use(remote, watchOf('desk'));
    expect(use.grant.id).toBe(own?.id ?? '');
    access.revoke(limit?.id ?? '');
    expect(codeOf(() => use.signal.throwIfAborted())).toBe('ACCESS_OVER_MACHINE');
    // The machine has it, and that alone gives a program on it nothing.
    access.allow(machine, { wants: [lightOf('desk')], ...ALWAYS });
    expect(codeOf(() => access.use(remote, lightOf('desk')))).toBe('ACCESS_REQUIRED');
    access.allow(machine, { wants: [watchOf('desk')], ...ALWAYS });
    clients.revoke(machine);
    expect(codeOf(() => access.use(remote, watchOf('desk')))).toBe('ACCESS_OVER_MACHINE');
  });

  test('a right the declaration no longer knows opens nothing and is told at the start', () => {
    const { db, access, program, clock } = setup();
    const player = program('Player');
    access.allow(player, { wants: [watchOf('desk'), lightOf('desk')], ...ALWAYS });
    const warned: unknown[] = [];
    const log = () => undefined;
    const fewer = defineAccess({
      where: WhereSchema,
      abilities: { light: ABILITIES.light },
    });
    const next = createLocalAccessStore({
      db,
      access: fewer,
      clients: { find: () => ({ machineId: null }), onChange: () => () => undefined },
      journal: createActivityJournal({ db }),
      now: clock.now,
      logger: {
        info: log,
        debug: log,
        error: log,
        warn: (_, data) => warned.push(data),
      },
    });
    opened.push(next);
    expect(warned).toEqual([{ rights: 1 }]);
    expect(next.overview().grants).toMatchObject([{ ability: 'light' }]);
  });
});

describe('for one use', () => {
  test('a command that succeeds spends it, one that fails does not', async () => {
    const { access, program } = setup();
    const player = program('Player');
    access.allow(player, { wants: [lightOf('desk')], ...ONCE });
    const failing = access.use(player, lightOf('desk')).run(() => {
      throw new Error('the lamp is away');
    });
    await expect(failing).rejects.toThrow('the lamp is away');
    expect(await access.use(player, lightOf('desk')).run(() => 'lit')).toBe('lit');
    expect(codeOf(() => access.use(player, lightOf('desk')))).toBe('ACCESS_REQUIRED');
  });

  test('a second use at the same time is refused, and a lasting right is taken first', () => {
    const { access, program } = setup();
    const player = program('Player');
    access.allow(player, { wants: [watchOf('desk')], ...ONCE });
    const first = access.use(player, watchOf('desk'));
    expect(codeOf(() => access.use(player, watchOf('desk')))).toBe('ACCESS_IN_USE');
    // The owner gives it for good while it is used once: the same right, and it is not spent.
    access.allow(player, { wants: [watchOf('desk')], ...ALWAYS });
    first.end({ spent: true });
    expect(access.find(player, watchOf('desk'))).toMatchObject({
      id: first.grant.id,
      once: false,
    });
  });

  test('a stream spends it when its reader leaves', async () => {
    const { access, program } = setup();
    const player = program('Player');
    access.allow(player, { wants: [watchOf('desk')], ...ONCE });
    const desk = camera();
    const pictures: string[] = [];
    const watching = (async () => {
      const use = access.use(player, watchOf('desk'));
      for await (const picture of use.follow(desk.source)) {
        pictures.push(picture);
        if (pictures.length === 2) break;
      }
    })();
    desk.show('one');
    await Bun.sleep(0);
    desk.show('two');
    await watching;
    expect(pictures).toEqual(['one', 'two']);
    expect(desk.state.isWatched).toBe(false);
    expect(codeOf(() => access.use(player, watchOf('desk')))).toBe('ACCESS_REQUIRED');
  });

  test('a camera that fails does not spend it, one that ends does', async () => {
    const { access, program } = setup();
    const player = program('Player');
    access.allow(player, { wants: [watchOf('desk')], ...ONCE });
    const drain = async (source: AsyncIterable<string>): Promise<void> => {
      for await (const _ of access.use(player, watchOf('desk')).follow(source));
    };
    async function* broken() {
      yield 'one';
      throw new Error('the camera is away');
    }
    await expect(drain(broken())).rejects.toThrow('the camera is away');
    async function* whole() {
      yield 'one';
    }
    await drain(whole());
    expect(access.find(player, watchOf('desk'))).toBeUndefined();
  });

  test('a restart of the service does not spend it, whether it was stopped or killed', async () => {
    const path = join(await sqliteScratchDir('stitchkit-access-'), 'home.db');
    const first = setup({ db: localServiceDatabase(path) });
    const player = first.program('Player');
    first.access.allow(player, { wants: [watchOf('desk')], ...ONCE });
    const desk = camera();
    const reader = first.access
      .use(player, watchOf('desk'))
      .follow(desk.source)
      [Symbol.asyncIterator]();
    const waiting = reader.next();
    // What a killed service leaves behind: the use goes on, and nobody has ended it.
    const killed = setup({ db: localServiceDatabase(path) });
    expect(killed.access.find(player, watchOf('desk'))?.once).toBe(true);

    first.access.close();
    await expect(waiting).rejects.toMatchObject({
      code: 'SERVICE_INTERRUPTED',
      status: 503,
    });
    // The server closes the stream of a reader after the store, as a reader that leaves would.
    await reader.return?.();
    expect(desk.state.isWatched).toBe(false);
    expect(codeOf(() => first.access.use(player, watchOf('desk')))).toBe(
      'SERVICE_INTERRUPTED',
    );
    const stopped = setup({ db: localServiceDatabase(path) });
    expect(stopped.access.use(player, watchOf('desk')).grant.once).toBe(true);
  });
});

describe('the end of a right', () => {
  test('taking it back breaks a stream off without waiting for its next item', async () => {
    const { access, program } = setup();
    const player = program('Player');
    const [grant] = access.allow(player, { wants: [watchOf('desk')], ...ALWAYS });
    const desk = camera();
    const use = access.use(player, watchOf('desk'));
    const reader = use.follow(desk.source)[Symbol.asyncIterator]();
    const waiting = reader.next();
    access.revoke(grant?.id ?? '');
    await expect(waiting).rejects.toMatchObject({ code: 'ACCESS_REVOKED', status: 403 });
    expect(desk.state.isWatched).toBe(false);
    await expect(reader.next()).rejects.toMatchObject({ code: 'ACCESS_REVOKED' });
    expect(codeOf(() => access.revoke('nothing'))).toBe('ACCESS_NOT_FOUND');
    expect(access.grant(grant?.id ?? '').where).toEqual(on('desk'));
  });

  test('a stream goes on when another right still allows it', () => {
    const { access, program } = setup({ covers: () => true });
    const player = program('Player');
    const [one] = access.allow(player, { wants: [watchOf('desk')], ...ALWAYS });
    const [other] = access.allow(player, { wants: [watchOf('door')], ...ALWAYS });
    const use = access.use(player, watchOf('desk'));
    access.revoke(one?.id ?? '');
    expect(use.signal.aborted).toBe(false);
    access.revoke(other?.id ?? '');
    expect(codeOf(() => use.signal.throwIfAborted())).toBe('ACCESS_REVOKED');
  });

  test('a stopped program loses what goes on and what it asked for', () => {
    const { access, clients, program } = setup();
    const player = program('Player');
    access.allow(player, { wants: [watchOf('desk')], ...ALWAYS });
    const request = access.ask(player, { wants: [lightOf('desk')], reason: 'A film' });
    const use = access.use(player, watchOf('desk'));
    clients.revoke(player);
    expect(codeOf(() => use.signal.throwIfAborted())).toBe('ACCESS_REVOKED');
    expect(access.request(request?.id ?? '').state).toBe('revoked');
    expect(access.overview().grants).toEqual([]);
    expect(codeOf(() => access.accept(request?.id ?? '', ALWAYS))).toBe(
      'CLIENT_REQUEST_CLOSED',
    );
  });

  test('the time breaks a stream off by itself', async () => {
    const { access, program } = setup({ now: Date.now });
    const player = program('Player');
    const until = Date.now() + 60;
    access.allow(player, { wants: [watchOf('desk')], once: false, until });
    const { signal } = access.use(player, watchOf('desk'));
    const reason = await new Promise((resolve) => {
      signal.addEventListener('abort', () => resolve(signal.reason));
    });
    expect(reason).toMatchObject({ code: 'ACCESS_EXPIRED' });
    expect(Date.now()).toBeGreaterThanOrEqual(until);
  });

  test('recheck asks covers again for what goes on', () => {
    const guarded = new Set<string>();
    const { access, program } = setup({
      covers: ({ where }, wanted) =>
        where.kind === 'devices' &&
        wanted.where.kind === 'device' &&
        !guarded.has(wanted.where.device),
    });
    const player = program('Player');
    const all = {
      where: { kind: 'devices' },
      ability: 'camera',
      action: 'watch',
    } as const;
    access.allow(player, { wants: [all], ...ALWAYS });
    const { signal } = access.use(player, watchOf('desk'));
    access.recheck();
    expect(signal.aborted).toBe(false);
    guarded.add('desk');
    access.recheck();
    expect(signal.aborted).toBe(true);
  });
});

describe('several holders', () => {
  /** A product whose programs come from outside: a session, its project and its machine. */
  const outside = (stopped: string[] = []) =>
    setup({
      clients: {
        find: (id) => (stopped.includes(id) ? undefined : { machineId: null }),
        onChange: () => () => undefined,
      },
    });
  const session = ['session:1', 'project:film', 'machine:den'] as const;
  const other = ['session:2', 'project:film', 'machine:den'] as const;
  const stranger = ['session:3', 'project:film', 'machine:hut'] as const;

  test('a right of the project or of the machine is enough, and the journal can name it', () => {
    const { access } = outside();
    const [wide] = access.allow('machine:den', { wants: [watchOf('desk')], ...ALWAYS });
    expect(access.use(session, watchOf('desk')).grant).toMatchObject({
      id: wide?.id,
      clientId: 'machine:den',
    });
    expect(access.find(other, watchOf('desk'))?.id).toBe(wide?.id ?? '');
    expect(codeOf(() => access.use(stranger, watchOf('desk')))).toBe('ACCESS_REQUIRED');
    expect(codeOf(() => access.use('session:1', watchOf('desk')))).toBe(
      'ACCESS_REQUIRED',
    );
  });

  test('a lasting right is taken before one for one use, and the own one among equals', () => {
    const { access } = outside();
    access.allow('session:1', { wants: [watchOf('desk')], ...ONCE });
    access.allow('machine:den', { wants: [watchOf('desk')], ...ALWAYS });
    expect(access.find(session, watchOf('desk'))?.clientId).toBe('machine:den');
    access.allow('project:film', { wants: [watchOf('desk')], ...ALWAYS });
    expect(access.find(session, watchOf('desk'))?.clientId).toBe('project:film');
  });

  test('a use goes on by another holder, and breaks off with the last one', () => {
    const { access } = outside();
    const [own] = access.allow('session:1', { wants: [watchOf('desk')], ...ALWAYS });
    const [wide] = access.allow('project:film', { wants: [watchOf('desk')], ...ALWAYS });
    const { signal } = access.use(session, watchOf('desk'));
    access.revoke(own?.id ?? '');
    expect(signal.aborted).toBe(false);
    access.revoke(wide?.id ?? '');
    expect(codeOf(() => signal.throwIfAborted())).toBe('ACCESS_REVOKED');
  });

  test('the program itself stays the limit: its machine, and that the owner stopped it', () => {
    const { access, clients, program } = setup();
    const machine = program('Laptop');
    const remote = program('Player on Laptop', machine);
    const family = program('Family');
    access.allow(family, { wants: [watchOf('desk')], ...ALWAYS });
    const both = [remote, family] as const;
    expect(codeOf(() => access.use(both, watchOf('desk')))).toBe('ACCESS_OVER_MACHINE');
    expect(access.state(both).grants).toMatchObject([{ clientId: family, open: false }]);
    expect(access.state(family).grants).toMatchObject([{ open: true }]);
    access.allow(machine, { wants: [watchOf('desk')], ...ALWAYS });
    const { signal } = access.use(both, watchOf('desk'));
    clients.revoke(remote);
    expect(codeOf(() => signal.throwIfAborted())).toBe('ACCESS_REVOKED');
    expect(codeOf(() => access.use(both, watchOf('desk')))).toBe('ACCESS_REQUIRED');
    expect(access.find(family, watchOf('desk'))).toBeDefined();
  });

  test('the owner answers one session with a right for its whole project', async () => {
    const { access } = outside();
    const wants = [watchOf('desk')];
    const feed = access.watch(other)[Symbol.asyncIterator]();
    await feed.next();
    const asked = access.ask(session, { wants, reason: 'A film' });
    expect(asked?.clientId).toBe('session:1');
    const answer = { ...ALWAYS, clientId: 'project:film', confirmedBy: 'touch-id' };
    const { grantIds } = access.accept(asked?.id ?? '', answer);
    const given = { id: grantIds[0], clientId: 'project:film', confirmedBy: 'touch-id' };
    expect(access.overview().grants).toMatchObject([given]);
    // The other session sees the right of the project, and not what the first one asked for.
    expect((await feed.next()).value).toMatchObject({
      change: { grants: [given], requests: [] },
    });
    expect(access.ask(other, { wants, reason: 'A film' })).toBeNull();
    expect(access.ask(stranger, { wants, reason: 'A film' })).toBeNull();
    expect(access.ask('session:3', { wants, reason: 'A film' })?.state).toBe('waiting');
  });

  test('confirmedBy is that of the last yes', () => {
    const { access } = outside();
    const wants = [watchOf('desk')];
    const until = Number.MAX_SAFE_INTEGER;
    access.allow('session:1', { wants, once: false, until, confirmedBy: 'window' });
    expect(access.find('session:1', watchOf('desk'))?.confirmedBy).toBe('window');
    const [longer] = access.allow('session:1', { wants, ...ALWAYS });
    expect(longer?.confirmedBy).toBeNull();
  });
});

describe('a request', () => {
  test('the same question is one request, and what is there already asks nobody', () => {
    const { access, clock, program } = setup({ deniedForMs: 5_000 });
    const player = program('Player');
    const wants = [watchOf('desk'), lightOf('desk')];
    const first = access.ask(player, { wants, reason: 'A film' });
    const again = access.ask(player, { wants: wants.toReversed(), reason: 'Please' });
    expect(again).toEqual(first);
    expect(access.overview().requests).toHaveLength(1);
    access.deny(first?.id ?? '');
    expect(access.ask(player, { wants, reason: 'A film' })?.state).toBe('denied');
    clock.pass(5_000);
    const later = access.ask(player, { wants, reason: 'A film' });
    expect(later?.state).toBe('waiting');
    access.accept(later?.id ?? '', ALWAYS);
    expect(access.ask(player, { wants, reason: 'A film' })).toBeNull();
  });

  test('the owner gives less, another place and another time', () => {
    const { access, clock, program } = setup();
    const player = program('Player');
    const request = access.ask(player, {
      wants: [watchOf('desk'), lightOf('desk')],
      reason: 'A film',
      term: ALWAYS,
    });
    expect(request).toMatchObject({ state: 'waiting', term: ALWAYS });
    const until = clock.now() + 60_000;
    const answer = { wants: [watchOf('door')], once: false, until };
    const accepted = access.accept(request?.id ?? '', answer);
    expect(accepted.state).toBe('accepted');
    const { grants } = access.state(player);
    expect(grants).toMatchObject([{ where: on('door'), until, reason: 'A film' }]);
    expect(accepted.grantIds).toEqual(grants.map(({ id }) => id));
    expect(codeOf(() => access.deny(request?.id ?? ''))).toBe('CLIENT_REQUEST_CLOSED');
  });

  test('a yes to a request never makes a right smaller', () => {
    const { access, clock, program } = setup();
    const player = program('Player');
    const until = clock.now() + 60_000;
    const wants = [watchOf('desk'), lightOf('desk')];
    const [held] = access.allow(player, { wants: [watchOf('desk')], once: false, until });
    const ask = () => access.ask(player, { wants, reason: 'A film', term: ALWAYS });
    for (const less of [ONCE, { once: false, until: until - 1 }]) {
      const accepted = access.accept(ask()?.id ?? '', less);
      expect(held && access.grant(held.id)).toEqual(held);
      expect(accepted.grantIds).toContain(held?.id ?? '');
      expect(access.find(player, lightOf('desk'))).toMatchObject(less);
    }
    // More than there was is given, and the owner may still make it shorter by hand.
    access.accept(ask()?.id ?? '', ALWAYS);
    expect(access.find(player, watchOf('desk'))?.until).toBeNull();
    access.allow(player, { wants: [watchOf('desk')], ...ONCE });
    expect(access.find(player, watchOf('desk'))?.once).toBe(true);
  });

  test('requestTtlMs ends a question nobody answered', () => {
    const { access, clock, program } = setup({ requestTtlMs: 1_000 });
    const player = program('Player');
    const request = access.ask(player, { wants: [watchOf('desk')], reason: 'A film' });
    clock.pass(1_000);
    expect(access.request(request?.id ?? '').state).toBe('expired');
    expect(codeOf(() => access.accept(request?.id ?? '', ALWAYS))).toBe(
      'CLIENT_REQUEST_CLOSED',
    );
  });

  test('a program waits for the answer and hears it at once', async () => {
    const { access, program } = setup();
    const player = program('Player');
    const request = access.ask(player, { wants: [watchOf('desk')], reason: 'A film' });
    const waiting = access.waitForAnswer(request?.id ?? '', { timeoutMs: 5_000 });
    access.deny(request?.id ?? '');
    expect((await waiting).state).toBe('denied');
  });

  test('one program cannot fill the screen of the owner', () => {
    const { access, program } = setup();
    const player = program('Player');
    const ask = (device: string) =>
      access.ask(player, { wants: [watchOf(device)], reason: 'A film' });
    for (let device = 0; device < 20; device += 1) ask(`${device}`);
    expect(codeOf(() => ask('one more'))).toBe('ACCESS_REQUESTS_FULL');
    expect(
      access.ask(program('Other'), { wants: [watchOf('desk')], reason: 'It' }),
    ).toEqual(expect.objectContaining({ state: 'waiting' }));
  });

  test('fits and the declaration refuse what does not exist', () => {
    const { access, program } = setup();
    const player = program('Player');
    const refused = (want: AccessWant<Where>): boolean =>
      codeOf(() => access.ask(player, { wants: [want], reason: 'It' })) instanceof
      z.ZodError;
    expect(refused({ ...watchOf('desk'), ability: 'toaster' })).toBe(true);
    expect(refused({ ...watchOf('desk'), ability: 'constructor' })).toBe(true);
    expect(refused({ ...watchOf('desk'), action: 'set' })).toBe(true);
    expect(refused({ where: on('desk'), ability: 'rules', action: 'edit' })).toBe(true);
    expect(refused(watchOf('desk'))).toBe(false);
    expect(JSON.stringify(z.toJSONSchema(home.schemas.want))).toContain('camera (watch)');
  });

  test('adds names only what the program would get more', () => {
    const { access, clock, program } = setup();
    const player = program('Player');
    const until = clock.now() + 60_000;
    access.allow(player, { wants: [watchOf('desk')], once: false, until });
    const adds = (term: { once: boolean; until: number | null }) =>
      access.adds(player, { wants: [watchOf('desk'), lightOf('desk')], ...term });
    expect(adds({ once: false, until })).toEqual([lightOf('desk')]);
    expect(adds({ once: false, until: until - 1 })).toEqual([lightOf('desk')]);
    expect(adds(ALWAYS)).toEqual([watchOf('desk'), lightOf('desk')]);
    // One use is no more than what holds for a while.
    expect(adds(ONCE)).toEqual([lightOf('desk')]);
  });
});

describe('over the wire', () => {
  test('a program watches, the owner takes the right back, and the stream ends with the code', async () => {
    const { access, clients, program } = setup();
    const player = program('Player');
    const contract = defineContract(
      { prefix: 'camera', scope: 'client' },
      {
        watch: {
          method: 'GET',
          path: '/watch',
          desc: 'Watch the desk',
          stream: { item: z.string() },
          refuses: [
            accessErrors.errors.ACCESS_REQUIRED,
            accessErrors.errors.ACCESS_REVOKED,
          ],
        },
        access: {
          method: 'GET',
          path: '/access',
          desc: 'What this program may do',
          stream: liveFeedStream({
            state: home.schemas.state,
            change: home.schemas.state,
          }),
        },
      },
    );
    const desk = camera();
    const handler = createHandler({
      services: [
        implement(contract, {
          watch: () => access.use(player, watchOf('desk')).follow(desk.source),
          access: () => access.watch(player),
        }),
      ],
    });
    const client = createClient(contract, {
      baseUrl: 'http://home.test',
      fetch: (input, init) => handler(new Request(input, init)),
    });
    await expect(client.watch()).rejects.toMatchObject({
      code: 'ACCESS_REQUIRED',
    });
    const [grant] = access.allow(player, { wants: [watchOf('desk')], ...ALWAYS });
    const own = (await client.access())[Symbol.asyncIterator]();
    expect((await own.next()).value).toMatchObject({
      state: { grants: [{ open: true }] },
    });
    const pictures = (await client.watch())[Symbol.asyncIterator]();
    const first = pictures.next();
    while (!desk.state.isWatched) await Bun.sleep(1);
    desk.show('one');
    expect((await first).value).toBe('one');
    const second = pictures.next();
    access.revoke(grant?.id ?? '');
    await expect(second).rejects.toMatchObject({ code: 'ACCESS_REVOKED' });
    expect((await own.next()).value).toMatchObject({ change: { grants: [] } });
    clients.revoke(player);
    await expect(own.next()).rejects.toMatchObject({ code: 'ACCESS_REVOKED' });
  });

  test('a database of the version before gets the tables and keeps its journal', () => {
    const [first] = LOCAL_SERVICE_MIGRATIONS.migrations;
    if (!first) throw new Error('there is no first version');
    const db: SqliteDatabase = new Database(':memory:');
    runSqliteMigrations(db, { ...LOCAL_SERVICE_MIGRATIONS, migrations: [first] });
    db.exec(`INSERT INTO stitchkit_activity (at, operation, kind, outcome)
      VALUES (1, 'light.set', 'change', 'succeeded')`);
    expect(() => createActivityJournal({ db })).toThrow('LOCAL_SERVICE_MIGRATIONS');
    runSqliteMigrations(db, LOCAL_SERVICE_MIGRATIONS);
    const journal = createActivityJournal({ db });
    expect(journal.list().entries).toMatchObject([
      { operation: 'light.set', grantId: null },
    ]);
    const { access, program } = setup({ db });
    const player = program('Player');
    access.allow(player, { wants: [watchOf('desk')], ...ALWAYS });
    expect(access.find(player, watchOf('desk'))).toBeDefined();
  });
});

describe('what is seen', () => {
  test('uses of the last day are those of the journal, and an uncounted action has none', () => {
    const { access, clock, journal, program } = setup();
    const player = program('Player');
    const see = { where: on('desk'), ability: 'state', action: 'see' } as const;
    const [light] = access.allow(player, { wants: [lightOf('desk'), see], ...ALWAYS });
    const press = () =>
      journal.begin({ operation: 'light.set', kind: 'change', grantId: light?.id ?? '' });
    press();
    clock.pass(24 * 60 * 60_000 + 1);
    press();
    press();
    journal.begin({ operation: 'light.set', kind: 'change' });
    const [lit, seen] = access.state(player).grants;
    expect(lit?.used).toEqual({ lastDay: 2, lastAt: clock.now() });
    expect(seen?.used).toBeNull();
    expect(journal.list({ grantId: light?.id ?? '' }).total).toBe(3);
  });

  test('the owner sees every change at once and a program only its own', async () => {
    const { access, clients, program } = setup();
    const player = program('Player');
    const other = program('Other');
    const owner = access.watchOverview()[Symbol.asyncIterator]();
    const own = access.watch(player)[Symbol.asyncIterator]();
    expect((await owner.next()).value).toMatchObject({ kind: 'snapshot' });
    expect((await own.next()).value).toMatchObject({
      kind: 'snapshot',
      state: { grants: [], requests: [] },
    });
    const next = own.next();
    access.ask(other, { wants: [watchOf('desk')], reason: 'A film' });
    expect((await owner.next()).value).toMatchObject({
      change: { requests: [{ clientId: other, state: 'waiting' }] },
    });
    access.allow(player, { wants: [lightOf('desk')], ...ALWAYS });
    expect((await next).value).toMatchObject({
      change: { grants: [{ clientId: player, ability: 'light' }], requests: [] },
    });
    const last = own.next();
    clients.revoke(player);
    await expect(last).rejects.toMatchObject({ code: 'ACCESS_REVOKED' });
    expect(codeOf(() => access.watch(player))).toBe('CLIENT_NOT_FOUND');
  });

  test('a new use reaches a feed that is open', async () => {
    const { access, journal, program } = setup();
    const player = program('Player');
    const [light] = access.allow(player, { wants: [lightOf('desk')], ...ALWAYS });
    const own = access.watch(player)[Symbol.asyncIterator]();
    await own.next();
    journal.begin({ operation: 'light.set', kind: 'change', grantId: light?.id ?? '' });
    expect((await own.next()).value).toMatchObject({
      change: { grants: [{ used: { lastDay: 1 } }] },
    });
  });

  test('the state is what the schema of the contract says', () => {
    const { access, program } = setup();
    const player = program('Player');
    access.allow(player, { wants: [lightOf('desk')], ...ALWAYS });
    access.ask(player, { wants: [watchOf('desk')], reason: 'A film', term: ONCE });
    const all = access.overview();
    expect(home.schemas.state.parse(all)).toEqual(all);
  });
});
