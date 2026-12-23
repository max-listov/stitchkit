/**
 * Bun closes a connection on which nothing moves for ten seconds, also while a handler works.
 * An operation that declares how long it may take is answered all the same.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { createClient } from '../src/entrypoints';
import { defineContract } from '../src/entrypoints/contract';
import {
  type BunServerConfig,
  createHandler,
  createServer,
  createUnixClientTransport,
  implement,
} from '../src/entrypoints/server';

const closing: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close();
});

const contract = defineContract(
  { prefix: 'lamp' },
  {
    fade: {
      method: 'POST',
      path: '/fade',
      desc: 'Fade slowly',
      timeout: 45_000,
      output: z.string(),
    },
    refuse: {
      method: 'POST',
      path: '/refuse',
      desc: 'Fail slowly',
      timeout: 45_000,
      output: z.string(),
    },
    state: { method: 'GET', path: '/state', desc: 'State', output: z.string() },
    watch: {
      method: 'GET',
      path: '/watch',
      desc: 'Changes',
      timeout: 45_000,
      stream: { item: z.string() },
    },
  },
);

function lamp(events: unknown[] = []) {
  return implement(contract, {
    fade: () => {
      events.push('works');
      return 'done';
    },
    refuse: () => {
      throw new Error('broken');
    },
    state: () => 'on',
    async *watch() {
      yield 'on';
    },
  });
}

describe('the idle limit of a connection', () => {
  function serve(bun?: BunServerConfig['bun']) {
    const events: unknown[] = [];
    const server = createServer({
      port: 0,
      hostname: '127.0.0.1',
      services: [lamp(events)],
      ...(bun && { bun }),
    });
    closing.push(() => server.shutdown({ gracePeriodMs: 100 }));
    const spy = spyOn(server.runtime, 'timeout').mockImplementation((_request, seconds) =>
      events.push(seconds),
    );
    closing.push(() => spy.mockRestore());
    return { events, client: createClient(contract, { baseUrl: server.url }) };
  }

  test('is lifted while an operation with its own `timeout` is answered, then restored', async () => {
    const { events, client } = serve();
    expect(await client.fade()).toBe('done');
    expect(events).toEqual([0, 'works', 10]);
    await expect(client.refuse()).rejects.toThrow();
    expect(events.slice(3)).toEqual([0, 10]);
  });

  test('is restored to what the application gave the server', async () => {
    const own = serve({ idleTimeout: 60 });
    await own.client.fade();
    expect(own.events).toEqual([0, 'works', 60]);
    const none = serve({ idleTimeout: 0 });
    await none.client.fade();
    expect(none.events).toEqual(['works']);
  });

  test('stays for an operation that declares nothing, and a stream has its own', async () => {
    const { events, client } = serve();
    await client.state();
    expect(events).toEqual([]);
    for await (const item of await client.watch()) expect(item).toBe('on');
    expect(events).toEqual([0]);
  });

  test('is left alone on a server the application started itself', async () => {
    const events: unknown[] = [];
    const handler = createHandler({ services: [lamp(events)] });
    const runtime = { timeout: (_: Request, seconds: number) => events.push(seconds) };
    const request = new Request('http://x/lamp/fade', { method: 'POST' });
    expect(await (await handler(request, runtime)).json()).toBe('done');
    expect(events).toEqual(['works']);
  });

  test('is absent on a Unix socket unless the application names one', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sk-idle-'));
    closing.push(() => rmSync(directory, { recursive: true }));
    const serving = spyOn(Bun, 'serve');
    closing.push(() => serving.mockRestore());
    for (const [name, bun, expected] of [
      ['none', undefined, 0],
      ['own', { idleTimeout: 60 }, 60],
    ] as const) {
      const socketPath = join(directory, `${name}.sock`);
      const server = createServer({
        unix: { path: socketPath, mode: 0o600 },
        services: [lamp()],
        ...(bun && { bun }),
      });
      closing.push(() => server.shutdown({ gracePeriodMs: 100 }));
      const transport = createUnixClientTransport({ socketPath });
      closing.push(() => transport.close());
      const client = createClient(contract, {
        baseUrl: 'http://lamp',
        fetch: transport.fetch,
      });
      expect(await client.fade()).toBe('done');
      expect(serving.mock.lastCall?.[0]).toMatchObject({ idleTimeout: expected });
    }
  });
});
