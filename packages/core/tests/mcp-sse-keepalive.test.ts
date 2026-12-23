import { afterEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { defineContract } from '../src/entrypoints/contract';
import { implement } from '../src/entrypoints/server';
import { createMcpHandler, type McpHttpHandler } from '../src/entrypoints/tools/mcp';

const KEEPALIVE = ': keepalive\n\n';
const URL_BASE = 'http://localhost/mcp';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function makeService() {
  return implement(
    defineContract(
      { prefix: 'orders' },
      {
        find: {
          method: 'GET',
          path: '/',
          desc: 'Find one customer order',
          input: z.object({ orderId: z.string().min(1) }),
          output: z.object({ found: z.string() }),
          tool: { name: 'orders_find' },
        },
      },
    ),
    {
      find: async ({ input }) => {
        await Bun.sleep(120);
        return { found: input.orderId };
      },
    },
  );
}

function makeHandler(options: {
  keepAliveMs?: number;
  stateless?: boolean;
  includeInputSchema?: boolean;
}): McpHttpHandler {
  const shared = {
    serverInfo: { name: 'keepalive', version: '1.0.0' },
    services: [makeService()],
    access: { open: 'local-operator' as const },
    auth: () => ({ sub: 'alice' }),
    ...(options.keepAliveMs !== undefined && { keepAliveMs: options.keepAliveMs }),
  };
  const handler = options.stateless
    ? createMcpHandler(shared)
    : createMcpHandler({
        ...shared,
        sessions: { principal: (auth) => auth.sub },
        discovery: {
          mode: 'lazy',
          initialTools: [],
          includeInputSchema: options.includeInputSchema,
        },
      });
  cleanups.push(() => handler.close());
  return handler;
}

type Send = (request: Request) => Promise<Response>;

function post(url: string, message: Record<string, unknown>, session?: string): Request {
  return new Request(url, {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      ...(session && { 'mcp-session-id': session, 'mcp-protocol-version': '2025-11-25' }),
    },
    body: JSON.stringify({ jsonrpc: '2.0', ...message }),
  });
}

async function openSession(send: Send, url = URL_BASE): Promise<string> {
  const response = await send(
    post(url, {
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'raw', version: '1.0.0' },
      },
    }),
  );
  await response.text();
  const session = response.headers.get('mcp-session-id');
  if (!session) throw new Error('no session id');
  return session;
}

function openStream(send: Send, session: string, url = URL_BASE): Promise<Response> {
  return send(
    new Request(url, {
      headers: {
        accept: 'text/event-stream',
        'mcp-session-id': session,
        'mcp-protocol-version': '2025-11-25',
      },
    }),
  );
}

/** Collect the stream until `until` holds, the stream ends or it breaks. */
async function collect(response: Response, until: (text: string) => boolean) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('no body');
  const decoder = new TextDecoder();
  let text = '';
  try {
    while (!until(text)) {
      const chunk = await reader.read();
      if (chunk.done) return { text, end: 'ended' };
      text += decoder.decode(chunk.value, { stream: true });
    }
  } catch {
    return { text, end: 'broken' };
  }
  return { text, end: 'open', cancel: () => reader.cancel() };
}

const count = (text: string) => text.split(KEEPALIVE).length - 1;

/** Intervals of one delay that are armed and not cleared. */
function watchIntervals(delayMs: number) {
  const { setInterval: realSet, clearInterval: realClear } = globalThis;
  const live = new Set<unknown>();
  globalThis.setInterval = Object.assign((...args: Parameters<typeof realSet>) => {
    const timer = realSet(...args);
    if (args[1] === delayMs) live.add(timer);
    return timer;
  }, realSet);
  globalThis.clearInterval = Object.assign((timer?: Parameters<typeof realClear>[0]) => {
    live.delete(timer);
    realClear(timer);
  }, realClear);
  cleanups.push(() => {
    globalThis.setInterval = realSet;
    globalThis.clearInterval = realClear;
  });
  return live;
}

describe('createMcpHandler keepAliveMs', () => {
  test('keepAliveMs keeps an idle GET stream open past the idle timeout of the server', async () => {
    // Bun 1.4.5 closes a stream after 4 s at `idleTimeout` 4 and below whatever is sent on it.
    const run = async (keepAliveMs: number) => {
      const handler = makeHandler({ keepAliveMs });
      const server = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        idleTimeout: 5,
        fetch: (r) => handler.fetch(r),
      });
      cleanups.push(() => server.stop(true));
      const url = server.url.href;
      const stream = await openStream(fetch, await openSession(fetch, url), url);
      expect(stream.status).toBe(200);
      const startedAt = performance.now();
      const result = await collect(stream, () => performance.now() - startedAt > 12_000);
      await result.cancel?.();
      return result;
    };
    const [kept, silent] = await Promise.all([run(1_000), run(0)]);
    expect(kept.end).toBe('open');
    expect(count(kept.text)).toBeGreaterThanOrEqual(10);
    // Control: the same server drops the same stream when nothing is sent.
    expect(silent.end).toBe('broken');
    expect(count(silent.text)).toBe(0);
  }, 20_000);

  test('a running call gets the comments too, with and without sessions', async () => {
    const call = {
      id: 2,
      method: 'tools/call',
      params: { name: 'orders_find', arguments: { orderId: 'o-1' } },
    };
    for (const [keepAliveMs, expected] of [
      [20, true],
      [0, false],
    ] as const) {
      const stateless = makeHandler({ keepAliveMs, stateless: true });
      const answer = await (await stateless.fetch(post(URL_BASE, call))).text();
      expect(answer).toContain('o-1');
      expect(count(answer) > 0).toBe(expected);

      const stateful = makeHandler({ keepAliveMs });
      const session = await openSession(stateful.fetch);
      const search = {
        id: 3,
        method: 'tools/call',
        params: { name: 'tool_search', arguments: { query: 'orders_find' } },
      };
      await (await stateful.fetch(post(URL_BASE, search, session))).text();
      const held = await (await stateful.fetch(post(URL_BASE, call, session))).text();
      expect(held).toContain('o-1');
      expect(count(held) > 0).toBe(expected);
    }
  });

  test('every way a stream ends clears its timer', async () => {
    const live = watchIntervals(37);
    const ends: Record<
      string,
      (
        handler: McpHttpHandler,
        session: string,
        cancel: () => Promise<void>,
      ) => Promise<unknown>
    > = {
      'client cancel': (_handler, _session, cancel) => cancel(),
      'session DELETE': (handler, session) =>
        handler.fetch(
          new Request(URL_BASE, {
            method: 'DELETE',
            headers: { 'mcp-session-id': session, 'mcp-protocol-version': '2025-11-25' },
          }),
        ),
      'handler close': (handler) => handler.close(),
    };
    for (const [name, end] of Object.entries(ends)) {
      const handler = makeHandler({ keepAliveMs: 37 });
      const session = await openSession(handler.fetch);
      expect([name, live.size]).toEqual([name, 0]);
      const stream = await collect(
        await openStream(handler.fetch, session),
        (text) => count(text) > 0,
      );
      expect([name, live.size]).toEqual([name, 1]);
      await end(handler, session, async () => stream.cancel?.());
      expect([name, live.size]).toEqual([name, 0]);
    }
  });

  test('defaults below the idle timeout Bun.serve applies and refuses an invalid interval', async () => {
    const live = watchIntervals(5_000);
    const handler = makeHandler({});
    const stream = await openStream(handler.fetch, await openSession(handler.fetch));
    expect(live.size).toBe(1);
    await stream.body?.cancel();
    expect(live.size).toBe(0);

    expect(() => makeHandler({ keepAliveMs: -1 })).toThrow(RangeError);
    expect(() => makeHandler({ keepAliveMs: 1.5 })).toThrow(RangeError);
  });

  test('a client that only POSTs calls a found tool from the schema in the search answer', async () => {
    const handler = makeHandler({ includeInputSchema: true });
    const session = await openSession(handler.fetch);
    const call = async (id: number, name: string, args: Record<string, unknown>) => {
      const response = await handler.fetch(
        post(
          URL_BASE,
          { id, method: 'tools/call', params: { name, arguments: args } },
          session,
        ),
      );
      const data = (await response.text())
        .split('\n')
        .findLast((line) => line.startsWith('data: {'));
      return z
        .object({ result: z.object({ structuredContent: z.unknown() }) })
        .parse(JSON.parse(data?.slice('data: '.length) ?? '{}')).result.structuredContent;
    };
    const { matches } = z
      .object({
        matches: z.array(
          z.object({
            name: z.string(),
            inputSchema: z.object({ required: z.array(z.string()) }),
          }),
        ),
      })
      .parse(await call(2, 'tool_search', { query: 'customer order' }));
    const [match] = matches;
    if (!match) throw new Error('nothing found');
    const args = Object.fromEntries(
      match.inputSchema.required.map((key) => [key, 'o-7']),
    );
    expect(await call(3, match.name, args)).toEqual({ found: 'o-7' });
  });
});
