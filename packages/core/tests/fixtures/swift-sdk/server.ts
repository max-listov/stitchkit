// The server Live.swift talks to: contract routes, and answers a conforming server never gives.
import { rmSync } from 'node:fs';
import { z } from 'zod';
import { AppError } from '../../../src/entrypoints/contract';
import { createLiveFeed } from '../../../src/entrypoints/live';
import { createHandler, implement } from '../../../src/entrypoints/server';
import { control } from './example';

const Asked = z.object({ how: z.string() });
const target = { kind: 'managed' as const, machine: 'm', session: 's' };
const session = {
  target,
  agent: 'open-code' as const,
  self: 'me',
  default: true,
  'exit-code': null,
};
const openStreams = new Set<AbortSignal>();

async function* events(how: string, signal: AbortSignal) {
  openStreams.add(signal);
  signal.addEventListener('abort', () => openStreams.delete(signal), { once: true });
  try {
    yield { event: 'session' as const, session };
    // Long enough for several heartbeats.
    await Bun.sleep(100);
    if (how === 'error')
      throw new AppError('BUSY', { message: 'Later', status: 409, retryable: true });
    if (how === 'forever')
      await new Promise((resolve) => signal.addEventListener('abort', resolve));
    yield { event: 'gone' as const, target };
  } finally {
    openStreams.delete(signal);
  }
}

/** Each service lives for one connection: the first stops after two changes, the next has forgotten a lamp. */
let lives = 0;
async function* lamps(floor: string) {
  if (floor === 'closed')
    throw new AppError('FORBIDDEN', { status: 403, retryable: false });
  lives += 1;
  const first = lives % 2 === 1;
  const on: Record<string, boolean> = first
    ? { hall: true, desk: true }
    : { desk: false };
  const feed = createLiveFeed<
    { on: Record<string, boolean> },
    { lamp: string; on: boolean }
  >({
    state: () => ({ on: { ...on } }),
  });
  let sent = 0;
  for await (const item of feed.open()) {
    yield item;
    sent += 1;
    // Slower than the reader takes it, so every state is seen.
    await Bun.sleep(30);
    if (sent === 3 && first) return;
    if (sent < 3) {
      on.hall = sent % 2 === 0;
      feed.publish({ lamp: 'hall', on: on.hall });
    }
  }
}

const handler = createHandler({
  services: [
    implement(control, {
      'session.list': () => ({
        protocol: 1 as const,
        sessions: [session, { ...session, label: 'x'.repeat(200_000), parent: target }],
        totals: { a: 1.5 },
        outcomes: [
          { action: 'probed' as const, ok: true as const },
          { action: 'probed' as const, ok: false as const, error: 'no' },
          { action: 'skipped' as const, why: 'later' },
        ],
        value: ['x'],
        extra: { nested: [1, null] },
      }),
      'session.send': ({ input }) => ({
        accepted: true as const,
        received: input,
        options: input.options ?? null,
      }),
      fail: async ({ input }) => {
        if (input.how === 'slow') await Bun.sleep(5_000);
        throw new AppError('SESSION_BUSY', {
          message: 'The session is busy',
          status: 409,
          retryable: true,
          details: { run: 7 },
        });
      },
      confirm: () => ({ done: true as const }),
      literals: () => ({
        list: ['on' as const],
        map: { a: 1 as const, b: null },
        choice: 'auto' as const,
      }),
      yes: () => true as const,
      marks: () => [
        { id: 1, name: 'n' },
        { id: 2, url: 'u' },
      ],
      count: () => 1,
      peek: () => 1,
      ticks: async function* () {
        yield 'tick' as const;
      },
      bulk: async function* () {
        yield 'x';
      },
      awkward: ({ input }) => input,
      remove: () => undefined,
      watch: ({ signal }) => events('end', signal),
      lamps: ({ params }) => lamps(params.floor),
      'watch.one': ({ input, signal }) => events(input.how, signal),
    }),
  ],
});

/** Bytes the client's side of the connection has taken from the endless stream. */
let pulled = 0;

/** Lines without end, produced only as fast as the connection takes them. */
function endless() {
  const line = new TextEncoder().encode(
    `{"type":"data","data":"${'x'.repeat(64 * 1024)}"}\n`,
  );
  pulled = 0;
  return lines(
    new ReadableStream({
      async pull(controller) {
        await Bun.sleep(0);
        pulled += line.length;
        if (pulled > 512 * 1024 * 1024) controller.close();
        else controller.enqueue(line);
      },
    }),
  );
}

/**
 * Lines as the contract's own server sends them. The type is not decoration: without one Apple's
 * URLSession holds the head of an answer back until it has 512 bytes to guess the type from.
 */
const lines = (body: string | ReadableStream) =>
  new Response(body, { headers: { 'content-type': 'application/x-ndjson' } });

const json = (body: string, init?: ResponseInit) =>
  new Response(body, { headers: { 'content-type': 'application/json' }, ...init });

/** Answers a conforming server never gives, or a newer one does. */
async function answer(request: Request): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (pathname === '/open-streams') return json(String(openStreams.size));
  if (pathname === '/pulled') return json(String(pulled));
  if (pathname === '/control/ticks')
    return lines('{"type":"data","data":"tick"}\n{"type":"data","data":"tock"}\n');
  if (pathname === '/control/bulk') return endless();
  if (pathname === '/control/marks')
    return json('[{"id":1,"name":"n"},{"id":2,"url":"u"},{"id":3,"name":"n","url":"u"}]');
  if (pathname === '/control/yes') {
    const { how } = Asked.parse(await request.clone().json());
    return json(how);
  }
  if (pathname === '/control/literals') {
    const { how } = Asked.parse(await request.clone().json());
    const good = { list: ['on'], map: { a: 1, b: null }, choice: 'auto', maybe: null };
    return json(JSON.stringify({ ...good, ...JSON.parse(how) }));
  }
  if (pathname === '/control/fail') {
    const { how } = Asked.parse(await request.clone().json());
    if (how === 'redirect')
      return new Response(null, {
        status: 307,
        headers: { location: 'http://127.0.0.1:9/' },
      });
    if (how === 'proxy') return new Response('<h1>Bad gateway</h1>', { status: 502 });
    if (how === 'newer')
      return json(
        JSON.stringify({ sessions: [{ ...session, agent: 'later', added: 1 }] }),
      );
    if (how === 'broken-promise')
      return json(
        JSON.stringify({
          sessions: [{ ...session, target: { ...target, kind: 'other' } }],
        }),
      );
    if (how === 'malformed')
      return json(JSON.stringify({ sessions: [session, { ...session, self: 5 }] }));
    if (how === 'not-json') return json('{');
  }
  if (pathname === '/control/watch' && request.method === 'POST') {
    const { how } = Asked.parse(await request.clone().json());
    if (how === 'silent')
      return lines(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              `${JSON.stringify({ type: 'data', data: { event: 'gone', target } })}\n`,
            );
          },
        }),
      );
    if (how === 'cut')
      return lines(
        `${JSON.stringify({ type: 'data', data: { event: 'gone', target } })}\n`,
      );
    if (how === 'newer')
      return lines(
        '{"type":"data","data":{"event":"moved","to":"x"}}\n\n{"type":"data","data":{"event":"gone","target":{"kind":"managed"}}}\n',
      );
    if (how === 'refused')
      return json('{"error":{"code":"FORBIDDEN","message":"No"}}', { status: 403 });
  }
  return handler(request);
}

/** Serve `answer` over TCP and at `socket`, with two raw listeners beside it. */
export function serveSwiftChecks(socket: string) {
  for (const path of [socket, `${socket}.cut`, `${socket}.slow`, `${socket}.early`])
    rmSync(path, { force: true });
  const tcp = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 0,
    fetch: answer,
  });
  const unix = Bun.serve({ unix: socket, fetch: answer });
  // A listener that accepts, answers a part and hangs up.
  const cut = Bun.listen({
    unix: `${socket}.cut`,
    socket: {
      data(peer) {
        peer.write('HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n{"sessions":[');
        peer.end();
      },
    },
  });
  // Answers at the first byte of a request and never reads the rest of it.
  const early = Bun.listen<{ bytes: Buffer } | undefined>({
    unix: `${socket}.early`,
    socket: {
      open(peer) {
        peer.data = undefined;
      },
      data(peer) {
        if (peer.data) return;
        peer.pause();
        const body = `{"sessions":[],"padding":"${'x'.repeat(3 * 1024 * 1024)}"}`;
        const rest = {
          bytes: Buffer.from(
            `HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
          ),
        };
        peer.data = rest;
        rest.bytes = rest.bytes.subarray(peer.write(rest.bytes));
      },
      drain(peer) {
        if (peer.data?.bytes.length)
          peer.data.bytes = peer.data.bytes.subarray(peer.write(peer.data.bytes));
      },
    },
  });
  // Correct HTTP in the worst pieces: an interim response, then a chunked body, a byte at a time.
  const slow = Bun.listen({
    unix: `${socket}.slow`,
    socket: {
      async data(peer) {
        const list = JSON.stringify({ sessions: [session] });
        const [head, tail] = [list.slice(0, 20), list.slice(20)];
        const chunk = (text: string) =>
          `${text.length.toString(16)};note=1\r\n${text}\r\n`;
        const response = `HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nTransfer-Encoding: Chunked\r\n\r\n${chunk(head)}${chunk(tail)}0\r\nX-Trailer: 1\r\n\r\n`;
        for (const char of response) {
          peer.write(char);
          await Bun.sleep(1);
        }
      },
    },
  });
  return {
    url: tcp.url.href,
    async stop() {
      cut.stop(true);
      slow.stop(true);
      early.stop(true);
      await Promise.all([tcp.stop(true), unix.stop(true)]);
    },
  };
}
