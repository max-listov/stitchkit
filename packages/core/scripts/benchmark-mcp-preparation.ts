/**
 * What one stateless MCP request costs on a small and on a large surface.
 *
 * `services` given as a function is prepared again for every request; the other two are prepared
 * once. Every answer is checked: a request that is refused is fast and says nothing.
 */
import { z } from 'zod';
import { defineContract } from '../src/entrypoints/contract';
import { implement } from '../src/entrypoints/server';
import { createMcpHandler } from '../src/tools/mcp/handler';

const ITERATIONS = 30;

function makeService(index: number) {
  const toolName = `benchmark_${index}`;
  return implement(
    defineContract(
      { prefix: toolName },
      {
        run: {
          method: 'POST',
          path: '/',
          desc: `Benchmark tool ${index}`,
          input: z.object({
            id: z.uuid(),
            label: z.string().min(1),
            enabled: z.boolean(),
            tags: z.array(z.string()),
            options: z.object({
              limit: z.number().int().positive(),
              cursor: z.string().optional(),
            }),
          }),
          output: z.object({
            id: z.uuid(),
            accepted: z.boolean(),
            entries: z.array(
              z.object({
                at: z.iso.datetime(),
                author: z.object({ id: z.uuid(), name: z.string() }).nullable(),
                state: z.enum(['open', 'closed']),
                body: z.discriminatedUnion('kind', [
                  z.object({ kind: z.literal('text'), text: z.string() }),
                  z.object({ kind: z.literal('file'), path: z.string(), bytes: z.int() }),
                ]),
              }),
            ),
          }),
          tool: { name: toolName },
        },
      },
    ),
    { run: ({ input }) => ({ id: input.id, accepted: input.enabled, entries: [] }) },
  );
}

const MESSAGES = {
  initialize: {
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'benchmark', version: '1' },
    },
  },
  list: { method: 'tools/list', params: {} },
  call: {
    method: 'tools/call',
    params: {
      name: 'benchmark_0',
      arguments: {
        id: '3f0c9a52-0d53-4c0e-9d9b-0c8f4b1f6a11',
        label: 'one',
        enabled: true,
        tags: [],
        options: { limit: 1 },
      },
    },
  },
} as const;

function request(message: (typeof MESSAGES)[keyof typeof MESSAGES]): Request {
  return new Request('http://127.0.0.1/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...message }),
  });
}

function handlerFor(services: ReturnType<typeof makeService>[]) {
  return createMcpHandler({
    access: { open: 'local-operator' },
    serverInfo: { name: 'benchmark', version: '1' },
    auth: () => ({ id: 'benchmark' }),
    services,
  });
}

function uncachedHandlerFor(services: ReturnType<typeof makeService>[]) {
  return createMcpHandler({
    access: { open: 'local-operator' },
    serverInfo: { name: 'benchmark', version: '1' },
    auth: () => ({ id: 'benchmark' }),
    services: () => services,
  });
}

function registryHandlerFor(services: ReturnType<typeof makeService>[]) {
  return createMcpHandler({
    access: { open: 'local-operator' },
    serverInfo: { name: 'benchmark', version: '1' },
    auth: () => ({ id: 'benchmark' }),
    surfaces: { benchmark: { services } },
    selectSurface: () => 'benchmark',
  });
}

interface Handler {
  fetch(request: Request): Promise<Response>;
}

async function answer(handler: Handler, name: keyof typeof MESSAGES): Promise<string> {
  const response = await handler.fetch(request(MESSAGES[name]));
  const text = await response.text();
  if (!response.ok || !text.includes('"result"') || text.includes('"isError":true'))
    throw new Error(`${name} answered ${response.status}: ${text.slice(0, 300)}`);
  return text;
}

/** Milliseconds of one request, after a first one that is not counted. */
async function timeRequests(handler: Handler): Promise<Record<string, number>> {
  const times: Record<string, number> = {};
  for (const name of ['initialize', 'list', 'call'] as const) {
    await answer(handler, name);
    const start = performance.now();
    for (let index = 0; index < ITERATIONS; index += 1) await answer(handler, name);
    times[name] = Number(((performance.now() - start) / ITERATIONS).toFixed(2));
  }
  return times;
}

async function benchmark(toolCount: number): Promise<void> {
  const services = Array.from({ length: toolCount }, (_, index) => makeService(index));
  handlerFor(services);
  const start = performance.now();
  for (let index = 0; index < ITERATIONS; index += 1) handlerFor(services);
  const constructionMs = Number(((performance.now() - start) / ITERATIONS).toFixed(2));
  const list = await answer(handlerFor(services), 'list');
  console.log(
    JSON.stringify({
      toolCount,
      constructionMs,
      staticServices: await timeRequests(handlerFor(services)),
      surfaces: await timeRequests(registryHandlerFor(services)),
      servicesPerRequest: await timeRequests(uncachedHandlerFor(services)),
      list: `${list.length} bytes, sha256 ${new Bun.CryptoHasher('sha256').update(list).digest('hex').slice(0, 16)}`,
    }),
  );
}

await benchmark(12);
await benchmark(300);
