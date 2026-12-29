// One contract the same checks run over, whatever carries it: HTTP, a Unix socket, or calls of a
// named service. Everything the checks have to know of the server they ask it, by a call.
import { z } from 'zod';
import {
  AppError,
  defineContract,
  defineErrors,
} from '../../../src/entrypoints/contract';
import { createLiveFeed, liveFeedStream } from '../../../src/entrypoints/live';
import {
  createHandler,
  generateSwiftSDK,
  implement,
  type SwiftSDKOptions,
} from '../../../src/entrypoints/server';

const busy = defineErrors({
  RELAY_BUSY: { status: 409, message: 'The relay is busy', retryable: true },
});
const event = z.discriminatedUnion('event', [
  z.object({ event: z.literal('line'), text: z.string() }),
  z.object({ event: z.literal('done') }),
]);
const LAMPS = z.object({ on: z.array(z.string()) });

export const relay = defineContract(
  { prefix: 'relay' },
  {
    text: {
      method: 'POST',
      path: '/text',
      desc: 'As much text as asked for',
      effect: 'read',
      input: z.object({ length: z.number().int() }),
      output: z.object({ text: z.string() }),
    },
    fail: {
      method: 'POST',
      path: '/fail',
      desc: 'Refuse, or never answer',
      effect: 'write',
      input: z.object({ how: z.enum(['busy', 'slow']) }),
      output: z.object({ done: z.boolean() }),
      timeout: 1500,
      refuses: [busy.errors.RELAY_BUSY],
    },
    open: {
      method: 'POST',
      path: '/open',
      desc: 'What the server still works on, and what a reader took of the endless stream',
      effect: 'read',
      output: z.object({
        calls: z.number().int(),
        streams: z.number().int(),
        pulled: z.number().int(),
      }),
    },
    watch: {
      method: 'POST',
      path: '/watch',
      desc: 'A few events, and an end as asked for',
      effect: 'read',
      input: z.object({ how: z.enum(['end', 'error', 'forever', 'refused']) }),
      stream: { item: event, heartbeatMs: 20 },
    },
    bulk: {
      method: 'POST',
      path: '/bulk',
      desc: 'More than anyone reads',
      effect: 'read',
      stream: { item: z.string() },
    },
    'lamp.on': {
      method: 'POST',
      path: '/lamps/on',
      desc: 'Turn a lamp on',
      effect: 'write',
      input: z.object({ lamp: z.string() }),
    },
    lamps: {
      method: 'POST',
      path: '/lamps',
      desc: 'The lamps, and each that is turned on. A connection brings one change',
      effect: 'read',
      input: z.object({ closed: z.boolean().optional() }),
      stream: liveFeedStream({
        state: LAMPS,
        change: z.object({ lamp: z.string() }),
        heartbeatMs: 20,
      }),
    },
  },
);

const calls = new Set<AbortSignal>();
const streams = new Set<AbortSignal>();
let pulled = 0;

/** Counts work until it is over or given up. */
function counted(among: Set<AbortSignal>, signal: AbortSignal) {
  const over = () => among.delete(signal);
  among.add(signal);
  signal.addEventListener('abort', over, { once: true });
  return over;
}

const given = (signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) resolve();
    signal.addEventListener('abort', () => resolve(), { once: true });
  });

const lamps: string[] = [];
const feed = createLiveFeed<z.infer<typeof LAMPS>, { lamp: string }>({
  state: () => ({ on: [...lamps] }),
});

/** The owner's side of the contract. */
export const relayHandler = createHandler({
  services: [
    implement(relay, {
      text: ({ input }) => ({ text: 'é'.repeat(input.length) }),
      fail: async ({ input, signal }) => {
        if (input.how === 'busy')
          throw new AppError('RELAY_BUSY', {
            message: 'The relay is busy',
            status: 409,
            retryable: true,
            details: { run: 7 },
          });
        if (!signal) throw new Error('The call came without a signal');
        const over = counted(calls, signal);
        await Promise.race([given(signal), Bun.sleep(10_000)]);
        over();
        signal.throwIfAborted();
        return { done: false };
      },
      open: () => ({ calls: calls.size, streams: streams.size, pulled }),
      watch: async function* ({ input, signal }) {
        if (input.how === 'refused')
          throw new AppError('FORBIDDEN', { message: 'No', status: 403 });
        const over = counted(streams, signal);
        try {
          yield { event: 'line' as const, text: 'one' };
          if (input.how === 'error')
            throw new AppError('BUSY', {
              message: 'Later',
              status: 409,
              retryable: true,
            });
          if (input.how === 'forever') await given(signal);
          yield { event: 'done' as const };
        } finally {
          over();
        }
      },
      bulk: async function* () {
        const line = 'x'.repeat(64 * 1024);
        pulled = 0;
        while (pulled < 512 * 1024 * 1024) {
          yield line;
          pulled += line.length;
        }
      },
      'lamp.on': ({ input }) => {
        lamps.push(input.lamp);
        feed.publish(input);
      },
      lamps: async function* ({ input }) {
        if (input.closed)
          throw new AppError('FORBIDDEN', { status: 403, retryable: false });
        let sent = 0;
        for await (const item of feed.open()) {
          yield item;
          sent += 1;
          if (sent === 2) return;
        }
      },
    }),
  ],
});

const Call = z.object({
  service: z.string(),
  operation: z.string(),
  payload: z.string(),
});

/** Serve the contract at `socket`, and at `/call` to those who know only a service and an operation. */
export function serveRelay(socket: string) {
  const answer = async (request: Request): Promise<Response> => {
    if (new URL(request.url).pathname !== '/call') return relayHandler(request);
    const call = Call.parse(await request.json());
    const endpoint = Object.entries(relay.endpoints).find(
      ([key]) => key === call.operation,
    );
    if (call.service !== 'demo.relay' || !endpoint)
      return new Response(null, { status: 404 });
    return relayHandler(
      new Request(`http://owner.invalid/relay${endpoint[1].path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: call.payload,
        signal: request.signal,
      }),
    );
  };
  const tcp = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 0,
    fetch: answer,
  });
  const unix = Bun.serve({ unix: socket, fetch: answer });
  // Takes a call, begins to answer and hangs up.
  const cut = Bun.listen({
    unix: `${socket}.cut`,
    socket: {
      data(peer) {
        peer.write('HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n{"text":');
        peer.end();
      },
    },
  });
  return {
    url: tcp.url.href,
    async stop() {
      cut.stop(true);
      await Promise.all([tcp.stop(true), unix.stop(true)]);
    },
  };
}

/** The client the checks are compiled with. */
export const relayClient = {
  services: { relay: { contract: relay } },
  unixSocket: true,
  serviceCalls: { relay: 'demo.relay' },
} satisfies SwiftSDKOptions;

// `bun relay.ts <directory>` writes the client there, serves at `<directory>/s` and says its address.
if (import.meta.main) {
  const [directory = '.'] = process.argv.slice(2);
  for (const [name, source] of Object.entries(generateSwiftSDK(relayClient)))
    await Bun.write(`${directory}/${name}`, source);
  console.log(serveRelay(`${directory}/s`).url);
}
