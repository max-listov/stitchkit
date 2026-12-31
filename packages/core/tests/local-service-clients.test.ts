import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { z } from 'zod';
import {
  defineSqliteMigrations,
  runSqliteMigrations,
} from '../src/entrypoints/application';
import {
  createActivityJournal,
  createCommandReceipts,
  createLocalClientStore,
  LOCAL_SERVICE_MIGRATIONS,
  type LocalClientStoreConfig,
} from '../src/entrypoints/local-service';
import {
  codeOf,
  handClock,
  localServiceDatabase,
} from './support/local-service-database';
import { sqliteScratchDir } from './support/sqlite-scratch';

const PolicySchema = z.object({
  rooms: z.array(z.string()),
  control: z.boolean(),
});
type Policy = z.infer<typeof PolicySchema>;

const NOTHING: Policy = { rooms: [], control: false };
const KITCHEN: Policy = { rooms: ['kitchen'], control: true };

const widens = (current: Policy, next: Policy): boolean =>
  (next.control && !current.control) ||
  next.rooms.some((room) => !current.rooms.includes(room));

function setup(options: Partial<LocalClientStoreConfig<Policy>> = {}) {
  const db = options.db ?? localServiceDatabase();
  const clock = handClock();
  const clients = createLocalClientStore({
    policySchema: PolicySchema,
    defaults: NOTHING,
    widens,
    keyPrefix: 'home_',
    now: clock.now,
    ...options,
    db,
  });
  return { db, clock, clients };
}

describe('connecting', () => {
  test('a program gets a key once and the database keeps only its hash', () => {
    const { db, clients } = setup();
    const { client, key, request } = clients.connect({ name: ' Panel ' });
    expect(request).toBeNull();
    expect(client).toMatchObject({ name: 'Panel', policy: NOTHING, lastUsedAt: null });
    expect(key.startsWith('home_')).toBe(true);
    expect(clients.authenticate(key).id).toBe(client.id);
    const stored = JSON.stringify(
      db.prepare('SELECT * FROM stitchkit_local_clients').all(),
    );
    expect(stored).not.toContain(key);
    expect(stored).toContain(client.keyPreview);
  });

  test('asking for more than the defaults connects with the defaults and waits', () => {
    const { clients } = setup();
    const { client, request } = clients.connect({ name: 'Panel', policy: KITCHEN });
    expect(client.policy).toEqual(NOTHING);
    expect(request).toMatchObject({ state: 'waiting', policy: KITCHEN });
    expect(clients.waiting()).toHaveLength(1);
  });

  test('one client over the limit is refused, and revoking one makes room', () => {
    const { clients } = setup({ maxClients: 2 });
    const first = clients.connect({ name: 'a' });
    clients.connect({ name: 'b' });
    expect(codeOf(() => clients.connect({ name: 'c' }))).toBe('CLIENTS_FULL');
    clients.revoke(first.client.id);
    expect(clients.connect({ name: 'c' }).client.name).toBe('c');
  });
});

describe('keys', () => {
  test('an unknown, a malformed and a revoked key are refused with their own code', () => {
    const { clients } = setup();
    const { client, key } = clients.connect({ name: 'Panel' });
    const other = setup().clients.connect({ name: 'Panel' }).key;
    expect(codeOf(() => clients.authenticate(other))).toBe('CLIENT_KEY_UNKNOWN');
    expect(codeOf(() => clients.authenticate('home_short'))).toBe('CLIENT_KEY_UNKNOWN');
    clients.revoke(client.id);
    expect(codeOf(() => clients.authenticate(key))).toBe('CLIENT_KEY_REVOKED');
  });

  test('the last call is written down once a minute', () => {
    const { clients, clock } = setup();
    const { client, key } = clients.connect({ name: 'Panel' });
    const first = clients.authenticate(key).lastUsedAt;
    clock.pass(59_000);
    clients.authenticate(key);
    expect(clients.get(client.id).lastUsedAt).toBe(first);
    clock.pass(1_000);
    clients.authenticate(key);
    expect(clients.get(client.id).lastUsedAt).toBe(clock.now());
  });

  test('the ID stays when the name changes', () => {
    const { clients } = setup();
    const { client, key } = clients.connect({ name: 'Panel' });
    clients.rename(client.id, 'Wall panel');
    expect(clients.authenticate(key)).toMatchObject({
      id: client.id,
      name: 'Wall panel',
    });
  });
});

describe('policies', () => {
  test('a narrower policy takes effect at once, a wider one only when the owner accepts', () => {
    const { clients } = setup({ defaults: KITCHEN });
    const { client, key } = clients.connect({ name: 'Panel' });
    expect(clients.requestPolicy(client.id, NOTHING)).toBeNull();
    expect(clients.authenticate(key).policy).toEqual(NOTHING);

    const request = clients.requestPolicy(client.id, KITCHEN);
    expect(clients.authenticate(key).policy).toEqual(NOTHING);
    const accepted = clients.accept(request?.id ?? '');
    expect(accepted).toMatchObject({ state: 'accepted', client: { policy: KITCHEN } });
    expect(clients.authenticate(key).policy).toEqual(KITCHEN);
  });

  test('a policy that gives one thing up and asks for another is wider', () => {
    const { clients } = setup({ defaults: KITCHEN });
    const { client } = clients.connect({ name: 'Panel' });
    const request = clients.requestPolicy(client.id, { rooms: ['hall'], control: false });
    expect(request?.state).toBe('waiting');
    expect(clients.get(client.id).policy).toEqual(KITCHEN);
  });

  test('a denied request leaves the policy and cannot be accepted later', () => {
    const { clients } = setup();
    const { client, request } = clients.connect({ name: 'Panel', policy: KITCHEN });
    expect(clients.deny(request?.id ?? '').state).toBe('denied');
    expect(codeOf(() => clients.accept(request?.id ?? ''))).toBe('CLIENT_REQUEST_CLOSED');
    expect(clients.get(client.id).policy).toEqual(NOTHING);
  });

  test('a request runs out, and accepting it then changes nothing', () => {
    const { clients, clock } = setup({ requestTtlMs: 1_000 });
    const { client, request } = clients.connect({ name: 'Panel', policy: KITCHEN });
    clock.pass(1_000);
    expect(codeOf(() => clients.accept(request?.id ?? ''))).toBe('CLIENT_REQUEST_CLOSED');
    expect(clients.request(request?.id ?? '').state).toBe('expired');
    expect(clients.waiting()).toEqual([]);
    expect(clients.get(client.id).policy).toEqual(NOTHING);
  });

  test('a new request replaces the one that waits, so the owner cannot accept what they did not see', () => {
    const { clients } = setup();
    const { client, request } = clients.connect({ name: 'Panel', policy: KITCHEN });
    const second = clients.requestPolicy(client.id, { rooms: ['safe'], control: true });
    expect(codeOf(() => clients.accept(request?.id ?? ''))).toBe('CLIENT_REQUEST_CLOSED');
    expect(clients.request(request?.id ?? '').state).toBe('replaced');
    expect(clients.waiting().map((waiting) => waiting.id)).toEqual([second?.id ?? '']);
  });

  test('a revoked client cannot be accepted, changed or asked for', () => {
    const { clients } = setup();
    const { client, request } = clients.connect({ name: 'Panel', policy: KITCHEN });
    clients.revoke(client.id);
    expect(clients.request(request?.id ?? '').state).toBe('revoked');
    expect(codeOf(() => clients.accept(request?.id ?? ''))).toBe('CLIENT_REQUEST_CLOSED');
    expect(codeOf(() => clients.requestPolicy(client.id, KITCHEN))).toBe(
      'CLIENT_REVOKED',
    );
    expect(codeOf(() => clients.setPolicy(client.id, KITCHEN))).toBe('CLIENT_REVOKED');
    expect(clients.list()).toEqual([]);
    expect(clients.list({ revoked: 'include' })).toHaveLength(1);
  });

  test('widens turned around is refused when the store is made', () => {
    expect(() => setup({ widens: () => true })).toThrow(
      'widens(policy, policy) must be false',
    );
  });

  test('a stored policy the schema no longer reads stops the start, naming the client', () => {
    const { db, clients } = setup();
    const { client } = clients.connect({ name: 'Panel' });
    db.prepare('UPDATE stitchkit_local_clients SET policy = ?').run('{"rooms":"all"}');
    expect(() => setup({ db })).toThrow(client.id);
  });
});

describe('waiting for the owner', () => {
  test('the wait ends with the answer', async () => {
    const { clients } = setup();
    const { request } = clients.connect({ name: 'Panel', policy: KITCHEN });
    const waited = clients.waitForDecision(request?.id ?? '', { timeoutMs: 60_000 });
    clients.accept(request?.id ?? '');
    expect((await waited).state).toBe('accepted');
  });

  test('the wait ends with its time, and with its signal', async () => {
    const { clients } = setup();
    const { request } = clients.connect({ name: 'Panel', policy: KITCHEN });
    const id = request?.id ?? '';
    expect((await clients.waitForDecision(id, { timeoutMs: 5 })).state).toBe('waiting');
    const controller = new AbortController();
    const waited = clients.waitForDecision(id, {
      timeoutMs: 60_000,
      signal: controller.signal,
    });
    controller.abort(new Error('left'));
    await expect(waited).rejects.toThrow('left');
  });

  test('a listener that throws does not undo the write or stop the next one', () => {
    const logged: string[] = [];
    const log = (message: string) => void logged.push(message);
    const { clients } = setup({
      logger: { info: log, warn: log, error: log, debug: log },
    });
    let told = 0;
    clients.onChange(() => {
      throw new Error('broken screen');
    });
    const stop = clients.onChange(() => {
      told += 1;
    });
    clients.connect({ name: 'a' });
    stop();
    clients.connect({ name: 'b' });
    expect(told).toBe(1);
    expect(clients.list()).toHaveLength(2);
    expect(logged).toEqual([
      'local clients change listener failed',
      'local clients change listener failed',
    ]);
  });
});

describe('the application’s database', () => {
  test('a version that was given out keeps its statements: a change to the tables is the next version', () => {
    // A database that ran a version refuses it with another checksum. Add a line, never change one.
    expect(
      LOCAL_SERVICE_MIGRATIONS.migrations.map(({ version, checksum }) => [
        version,
        checksum,
      ]),
    ).toEqual([
      [1, '595e9b38'],
      [2, '17350408'],
    ]);
  });

  test('the tables stand beside the application’s migrations, each with its own versions', () => {
    const db = new Database(':memory:');
    const own = defineSqliteMigrations([
      { version: 1, name: 'devices', statements: ['CREATE TABLE devices (id TEXT)'] },
    ]);
    expect(runSqliteMigrations(db, { scope: 'home', migrations: own })).toEqual([1]);
    expect(runSqliteMigrations(db, LOCAL_SERVICE_MIGRATIONS)).toEqual([1, 2]);
    expect(runSqliteMigrations(db, LOCAL_SERVICE_MIGRATIONS)).toEqual([]);
    expect(runSqliteMigrations(db, { scope: 'home', migrations: own })).toEqual([]);
  });

  test('a database without the tables is refused with the call that makes them', () => {
    const db = new Database(':memory:');
    const missing = 'runSqliteMigrations(db, LOCAL_SERVICE_MIGRATIONS)';
    expect(() => setup({ db })).toThrow(missing);
    expect(() => createCommandReceipts({ db })).toThrow(missing);
    expect(() => createActivityJournal({ db })).toThrow(missing);
  });

  test('a change inside the application’s transaction commits and rolls back with it', () => {
    const { db, clients } = setup();
    db.exec('BEGIN');
    clients.connect({ name: 'kept' });
    db.exec('COMMIT');
    db.exec('BEGIN');
    clients.connect({ name: 'undone' });
    db.exec('ROLLBACK');
    expect(clients.list().map((client) => client.name)).toEqual(['kept']);
  });

  test('a refused call inside the application’s transaction undoes only itself', () => {
    const { db, clients } = setup({ maxClients: 1 });
    db.exec('BEGIN');
    clients.connect({ name: 'kept' });
    expect(codeOf(() => clients.connect({ name: 'refused' }))).toBe('CLIENTS_FULL');
    db.exec('COMMIT');
    expect(clients.list().map((client) => client.name)).toEqual(['kept']);
  });

  test('a step takes the write lock before it reads', async () => {
    const path = join(await sqliteScratchDir('stitchkit-local-service-'), 'home.db');
    const { clients } = setup({ db: localServiceDatabase(path) });
    const { client } = clients.connect({ name: 'Panel' });
    const other = new Database(path);
    other.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE');
    let read = false;
    const watching = setup({
      db: localServiceDatabaseReading(path, () => {
        read = true;
      }),
    }).clients;
    read = false;
    expect(() => watching.setPolicy(client.id, KITCHEN)).toThrow('database is locked');
    expect(read).toBe(false);
    other.exec('ROLLBACK');
    expect(watching.setPolicy(client.id, KITCHEN).policy).toEqual(KITCHEN);
  });
});

/** A connection that tells when a row is read. */
function localServiceDatabaseReading(path: string, onRead: () => void) {
  const db = new Database(path);
  db.exec('PRAGMA busy_timeout = 0');
  return {
    exec: (sql: string) => void db.exec(sql),
    close: () => db.close(),
    prepare(sql: string) {
      const statement = db.prepare(sql);
      return {
        run: statement.run.bind(statement),
        all: statement.all.bind(statement),
        get(...parameters: Parameters<typeof statement.get>) {
          onRead();
          return statement.get(...parameters);
        },
      };
    },
  };
}
