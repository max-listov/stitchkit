/** One call connects a program to a local service, whatever the service is doing at that moment. */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { createClient, createHttpClient } from '../src/entrypoints';
import { defineContract } from '../src/entrypoints/contract';
import { followLiveFeed } from '../src/entrypoints/live';
import {
  connectLocalService,
  type LocalServiceConfig,
  programKeyPath,
} from '../src/entrypoints/local-service';
import { createServer, implement } from '../src/entrypoints/server';
import {
  createSpokenCommands,
  createSpokenCommandsContract,
  spokenCommand,
} from '../src/entrypoints/spoken-commands';
import { homeContract, serveHome } from './support/local-service-home';
import { reapAfterEachTest, trackProcess } from './support/process-reaper';
import { until } from './support/until';

reapAfterEachTest();

const closing: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close();
});

const contracts = { home: homeContract };

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'sk-home-'));
  closing.push(() => rmSync(directory, { recursive: true, force: true }));
  const socketPath = join(directory, 'home.sock');
  const keyPath = join(directory, 'keys', 'panel.key');
  let registered = 0;
  const serve = (
    ...args: Parameters<typeof serveHome> extends [string, ...infer Rest] ? Rest : never
  ) => {
    const home = serveHome(socketPath, ...args);
    closing.push(home.stop);
    return home;
  };
  type Config = LocalServiceConfig<typeof contracts>;
  const connect = (
    options: Partial<Pick<Config, 'headers' | 'startTimeoutMs' | 'maxConnections'>> & {
      key?: string | null;
    } = {},
  ) => {
    const { key, ...rest } = options;
    const shared = { socketPath, contracts, startTimeoutMs: 2_000, ...rest };
    const connection =
      key !== undefined
        ? connectLocalService({ ...shared, key })
        : connectLocalService({
            ...shared,
            keyPath,
            register: async ({ home }) => {
              registered += 1;
              return (await home.connect({ name: 'panel' })).key;
            },
          });
    closing.push(connection.close);
    return connection;
  };
  return { directory, socketPath, keyPath, serve, connect, registered: () => registered };
}

describe('the key', () => {
  test('is asked for once and kept in a private file', async () => {
    const { serve, connect, keyPath, registered } = setup();
    serve();
    const first = connect();
    const { id } = await first.clients.home.whoami();
    expect(statSync(keyPath).mode & 0o777).toBe(0o600);
    expect(statSync(join(keyPath, '..')).mode & 0o777).toBe(0o700);
    const second = connect();
    expect((await second.clients.home.whoami()).id).toBe(id);
    expect(registered()).toBe(1);
  });

  test('is asked for by the first call, and once by calls made together', async () => {
    const { serve, connect, directory, registered } = setup();
    const { clients } = connect();
    await Bun.sleep(30);
    expect(readdirSync(directory)).toEqual([]);
    serve();
    const ids = await Promise.all(
      [1, 2, 3].map(async () => (await clients.home.whoami()).id),
    );
    expect(new Set(ids).size).toBe(1);
    expect(registered()).toBe(1);
  });

  test('is kept for the others when one call stops waiting for it', async () => {
    const { serve, connect, registered } = setup();
    const { clients } = connect();
    const given = clients.home.whoami.withOptions({ signal: AbortSignal.timeout(20) });
    const other = clients.home.whoami();
    await expect(given).rejects.toThrow();
    serve();
    expect((await other).id).toBeString();
    expect(registered()).toBe(1);
  });

  test('processes that start at once become one client', async () => {
    const { serve, socketPath, keyPath } = setup();
    const home = serve();
    const programs = Array.from({ length: 4 }, () => {
      const child = Bun.spawn(
        [
          process.execPath,
          join(import.meta.dir, 'fixtures/local-service-program.ts'),
          socketPath,
          keyPath,
        ],
        { stdout: 'pipe', stderr: 'inherit' },
      );
      trackProcess(child.pid);
      return new Response(child.stdout).text();
    });
    const ids = await Promise.all(programs);
    expect(new Set(ids).size).toBe(1);
    expect(home.clients.list()).toHaveLength(1);
  });

  test('that others may read is refused', async () => {
    const { serve, connect, keyPath } = setup();
    serve();
    await connect().clients.home.whoami();
    chmodSync(keyPath, 0o644);
    await expect(connect().clients.home.whoami()).rejects.toThrow('chmod 600');
  });

  test('a service that has forgotten its clients gets a new one, once for calls made together', async () => {
    const { serve, connect, keyPath, registered } = setup();
    const before = serve();
    const { clients } = connect();
    await clients.home.whoami();
    const old = readFileSync(keyPath, 'utf8');
    await before.stop();
    const after = serve();
    const ids = await Promise.all(
      [1, 2, 3].map(async () => (await clients.home.whoami()).id),
    );
    expect(new Set(ids).size).toBe(1);
    expect(registered()).toBe(2);
    expect(after.clients.list()).toHaveLength(1);
    expect(readFileSync(keyPath, 'utf8')).not.toBe(old);
  });

  test('is renewed when the first call is a spoken command, which declares what it refuses', async () => {
    const { serve, directory, connect, keyPath } = setup();
    // The key is one of a service that has forgotten it.
    const before = serve();
    await connect().clients.home.whoami();
    await before.stop();
    const { clients: store } = serve();
    const spoken = createSpokenCommands({
      product: 'home',
      about: 'A home',
      commands: {
        light: spokenCommand({
          when: 'Switches the light on',
          phrases: ['light on'],
          effect: 'write',
          slots: {},
          run: (_named, { request }) => ({
            code: 'light-on',
            text: store.authenticate(request ?? '').name,
          }),
        }),
      },
    });
    const contract = createSpokenCommandsContract({ scope: 'public' });
    const socketPath = join(directory, 'spoken.sock');
    const server = createServer({
      unix: { path: socketPath, mode: 0o600 },
      services: [implement(contract, spoken.handlers)],
    });
    closing.push(() => server.shutdown({ gracePeriodMs: 100 }));
    const { clients, close } = connectLocalService({
      socketPath,
      contracts: { spoken: contract },
      keyPath,
      register: async () => store.connect({ name: 'panel' }).key,
    });
    closing.push(close);
    expect(await clients.spoken.run({ command: 'light', named: {} })).toEqual({
      code: 'light-on',
      text: 'panel',
    });
  });

  test('a revoked client is told so and does not register again', async () => {
    const { serve, connect, registered } = setup();
    const home = serve();
    const { clients } = connect();
    home.clients.revoke((await clients.home.whoami()).id);
    await expect(clients.home.whoami()).rejects.toMatchObject({
      code: 'CLIENT_KEY_REVOKED',
    });
    expect(registered()).toBe(1);
  });

  test('a key another process has renewed is taken from the file', async () => {
    const { serve, connect, keyPath, registered } = setup();
    const home = serve();
    const { clients } = connect();
    await clients.home.whoami();
    await home.stop();
    const again = serve();
    writeFileSync(keyPath, again.clients.connect({ name: 'panel' }).key, { mode: 0o600 });
    await clients.home.whoami();
    expect(registered()).toBe(1);
  });
});

describe('a key the program was given', () => {
  test('is used as it is, and no file is written', async () => {
    const { serve, connect, keyPath, registered } = setup();
    const home = serve();
    const { client, key } = home.clients.connect({ name: 'given' });
    const { clients } = connect({ key });
    expect((await clients.home.whoami()).id).toBe(client.id);
    expect(registered()).toBe(0);
    expect(existsSync(keyPath)).toBe(false);
  });

  test('null sends none, for a socket that the mode of its file guards', async () => {
    const { serve, connect, keyPath, registered } = setup();
    const home = serve();
    const { clients } = connect({ key: null });
    // The one call of this service that asks for no key.
    expect((await clients.home.connect({ name: 'by hand' })).key).toStartWith('home_');
    await expect(clients.home.whoami()).rejects.toMatchObject({
      code: 'CLIENT_KEY_UNKNOWN',
    });
    expect(home.clients.list().map(({ name }) => name)).toEqual(['by hand']);
    expect(registered()).toBe(0);
    expect(existsSync(keyPath)).toBe(false);
  });

  test('is not replaced when the service does not know it', async () => {
    const { serve, connect, registered } = setup();
    const home = serve();
    const { clients } = connect({ key: `home_${'0'.repeat(43)}` });
    await expect(clients.home.whoami()).rejects.toMatchObject({ status: 401 });
    expect(registered()).toBe(0);
    expect(home.clients.list()).toEqual([]);
  });
});

describe('a service that is not there', () => {
  test('is waited for as long as this request may wait', async () => {
    const { serve, connect } = setup();
    const home = serve();
    const asked: string[] = [];
    const { clients } = connect({
      startTimeoutMs: ({ method }) => {
        asked.push(method);
        return method === 'GET' ? 2_000 : 0;
      },
    });
    await clients.home.whoami();
    asked.length = 0;
    await home.stop();
    const reading = clients.home.whoami();
    // The command is refused at once and never reaches the service that starts a moment later.
    await expect(clients.home.set({ on: true })).rejects.toThrow(
      'Unix socket connection failed',
    );
    await Bun.sleep(40);
    const again = serve(home.database);
    expect((await reading).id).toBeString();
    expect(again.switched()).toBe(0);
    expect(asked.sort()).toEqual(['GET', 'POST']);
  });

  test('is waited for while it starts and while it restarts', async () => {
    const { serve, connect } = setup();
    const { clients } = connect();
    const first = clients.home.whoami();
    await Bun.sleep(60);
    const home = serve();
    await first;
    await home.stop();
    const calling = clients.home.set({ on: true });
    await Bun.sleep(60);
    const again = serve(home.database);
    expect(await calling).toEqual({ lamp: true });
    expect(again.switched()).toBe(1);
  });

  test('fails the call when the time is over, or with the signal of the call', async () => {
    const { serve, connect } = setup();
    const late = connect({ startTimeoutMs: 40 });
    await expect(late.clients.home.whoami()).rejects.toThrow(
      'Unix socket connection failed',
    );
    const home = serve();
    // The program that found nobody asks again with its next call.
    await late.clients.home.whoami();
    const { clients } = connect();
    await clients.home.whoami();
    await home.stop();
    const signal = AbortSignal.timeout(30);
    const started = performance.now();
    await expect(clients.home.whoami.withOptions({ signal })).rejects.toThrow();
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe('the connection', () => {
  test('asks the program what it says about itself before each request', async () => {
    const { serve, connect } = setup();
    serve();
    const speaker = new AsyncLocalStorage<string>();
    const { clients } = connect({
      headers: () => ({ 'x-client-session': speaker.getStore() ?? 'nobody' }),
    });
    const sessions = ['screen', 'voice', 'rule'].map((name) =>
      speaker.run(name, async () => (await clients.home.whoami()).session),
    );
    expect(await Promise.all(sessions)).toEqual(['screen', 'voice', 'rule']);
    expect((await clients.home.whoami()).session).toBe('nobody');
  });

  test('carries what the program says about itself, and a live feed across a restart', async () => {
    const { serve, connect } = setup();
    const home = serve();
    const { clients } = connect({
      headers: { 'x-client-session': 's1' },
      maxConnections: 2,
    });
    expect((await clients.home.whoami()).session).toBe('s1');
    const lamp = followLiveFeed<{ lamp: boolean }, boolean>({
      open: (signal) => clients.home.watch.withOptions({ signal }),
      apply: (_state, on) => ({ lamp: on }),
    });
    closing.push(lamp.close);
    expect(await lamp.ready()).toEqual({ lamp: false });
    await clients.home.set({ on: true });
    await until(() => lamp.getSnapshot().state?.lamp === true, 'the change');
    await home.stop();
    await until(() => lamp.getSnapshot().phase === 'unavailable', 'the break');
    serve(home.database);
    expect(await lamp.ready()).toEqual({ lamp: false });
  });

  test('serves a client that is built elsewhere, a CLI or an MCP server', async () => {
    const { serve, connect } = setup();
    serve();
    const { fetch, clients } = connect();
    const http = createHttpClient({ baseUrl: 'http://home', fetch });
    const { id } = await createClient(homeContract, http).whoami();
    expect(id).toBe((await clients.home.whoami()).id);
  });

  test('lets an operation take as long as its own `timeout` says', async () => {
    const { socketPath } = setup();
    const lamp = defineContract(
      { prefix: 'lamp' },
      {
        fade: {
          method: 'POST',
          path: '/fade',
          desc: 'Fade slowly',
          timeout: 45_000,
          output: z.string(),
        },
      },
    );
    let arrived = 0;
    let faded = Promise.withResolvers<string>();
    const server = createServer({
      unix: { path: socketPath, mode: 0o600 },
      services: [
        implement(lamp, {
          fade: () => {
            arrived += 1;
            return faded.promise;
          },
        }),
      ],
    });
    closing.push(() => server.shutdown({ gracePeriodMs: 100 }));
    const { clients, close } = connectLocalService({
      socketPath,
      contracts: { lamp },
      key: null,
    });
    closing.push(close);

    // The long timers of a call are held here and run out when the test says how late it is.
    const held: { ms: number; expire: () => void }[] = [];
    const holding = new Proxy(globalThis.setTimeout, {
      apply(target, self, args: unknown[]) {
        const [expire, ms] = args;
        if (typeof expire === 'function' && typeof ms === 'number' && ms >= 10_000)
          held.push({ ms, expire: () => void expire() });
        return Reflect.apply(target, self, args);
      },
    });
    const spy = spyOn(globalThis, 'setTimeout').mockImplementation(holding);
    closing.push(() => spy.mockRestore());
    const isNow = (ms: number) => {
      for (const timer of held.splice(0))
        if (timer.ms <= ms) timer.expire();
        else held.push(timer);
    };

    const answered = clients.lamp.fade();
    await until(() => arrived === 1, 'the call');
    isNow(44_999);
    faded.resolve('done');
    expect(await answered).toBe('done');

    held.splice(0);
    faded = Promise.withResolvers();
    const late = clients.lamp.fade();
    await until(() => arrived === 2, 'the second call');
    isNow(45_000);
    await expect(late).rejects.toThrow('Request timed out');
    faded.resolve('too late');
  });

  test('is made without looking at the socket, and closed without having been used', async () => {
    const { directory } = setup();
    const { clients, close } = connectLocalService({
      socketPath: join(directory, 'long'.repeat(40), 'home.sock'),
      contracts,
      key: null,
    });
    await expect(clients.home.whoami()).rejects.toThrow('exceeding the 103-byte');
    await close();
    await connectLocalService({ socketPath: '/nowhere', contracts, key: null }).close();
  });

  test('close ends calls under way', async () => {
    const { serve, connect } = setup();
    serve();
    const connection = connect();
    const calling = connection.clients.home.whoami();
    await connection.close();
    await expect(calling).rejects.toThrow();
    await expect(connection.clients.home.whoami()).rejects.toThrow('closed');
  });
});

describe('programKeyPath', () => {
  const file = (name: string) => programKeyPath('/state/clients', name);

  test('keeps a plain name and gives any other name a file of its own', () => {
    expect(file('wall-panel')).toBe('/state/clients/wall-panel.key');
    expect(file(' Wall-Panel ')).toBe(file('wall-panel'));
    expect(file('Wall panel')).toMatch(
      /^\/state\/clients\/wall-panel\.[0-9a-f]{12}\.key$/,
    );
    expect(file('Wall panel')).not.toBe(file('wall_ panel'));
    expect(file('\u7535\u8bdd')).toMatch(
      /^\/state\/clients\/program\.[0-9a-f]{12}\.key$/,
    );
    expect(file('caf\u00e9')).toBe(file('cafe\u0301'));
  });

  test('never leaves the folder', () => {
    for (const name of [
      '../../etc/passwd',
      '/etc/passwd',
      '..',
      '.',
      'a/../b',
      'x'.repeat(120),
    ]) {
      expect(dirname(file(name))).toBe('/state/clients');
      expect(file(name).length).toBeLessThan(90);
    }
  });
});
