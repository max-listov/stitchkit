/**
 * Tolerant client-side response reading and `RESPONSE_CONTRACT_MISMATCH` (ADR 0356):
 * - Servers stay strict producers (`z.strictObject()` still rejects extra handler fields).
 * - Clients (`createClient` over both `HttpClient` and bare `fetch`, `implementRemote`,
 *   and `parseContractStream`) strip unknown object keys recursively across every Zod v4
 *   composite and recursive schema without mutating the authored schema.
 * - Remaining schema mismatches and body-presence mismatches raise `ApiError('RESPONSE_CONTRACT_MISMATCH')`
 *   with `status: 0`, `retryable: false`, `details.operation`, `details.responseReceived: true`,
 *   and bounded `details.issues` — projected by `implementRemote` to `502` (`retryable: false`),
 *   never `500 INTERNAL_SERVER_ERROR` or raw `ZodError`.
 */

import { describe, expect, test } from 'bun:test';
import { ZodError, z } from 'zod';
import { ApiError } from '../src/browser/api-error';
import { createClient } from '../src/browser/client';
import { createHttpClient } from '../src/browser/http';
import { forgivingResponseSchema } from '../src/browser/response-contract';
import type { ContractDef, EndpointDef } from '../src/contract/define';
import {
  defineContract,
  defineErrors,
  STITCH_ERROR_STATUS,
} from '../src/entrypoints/contract';
import { implementRemote } from '../src/entrypoints/remote';
import { createErrorHook, createHandler, implement } from '../src/entrypoints/server';
import { createToolInvoker } from '../src/entrypoints/tools';
import { shaped } from './support/narrow';

type TransportKind = 'http' | 'fetch';

function makeFetch(handler: (request: Request) => Response | Promise<Response>) {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    return await handler(req);
  };
}

function makeClient<const T extends Record<string, EndpointDef>>(
  kind: TransportKind,
  contract: ContractDef<T>,
  responder: (request: Request) => Response | Promise<Response>,
) {
  const customFetch = makeFetch(responder);
  if (kind === 'http') {
    const http = createHttpClient({
      baseUrl: 'http://contract.test',
      fetch: customFetch,
      retry: { limit: 0 },
    });
    return createClient(contract, http);
  }
  return createClient(contract, {
    baseUrl: 'http://contract.test',
    fetch: customFetch,
    retry: { limit: 0 },
  });
}

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  if (!headers.has('content-type')) headers.set('content-type', 'application/json');
  return new Response(JSON.stringify(body), { status: 200, ...init, headers });
}

describe('forgivingResponseSchema — Zod v4 composites, recursion & non-mutation', () => {
  test('strips unknown keys across arrays, tuples, records, unions, intersections, wrappers, maps, sets and pipes while preserving loose, catchall and refine', () => {
    const StrictLeaf = z.strictObject({ a: z.string() });
    const LooseBag = z.looseObject({ keep: z.number() });
    const CatchallStrict = z
      .object({ id: z.string() })
      .catchall(z.strictObject({ ok: z.boolean() }));
    const RefinedStrict = z
      .strictObject({ n: z.number() })
      .refine((v) => v.n > 0, { message: 'must be positive' });
    const StrictCodec = z.codec(
      z.strictObject({ raw: z.string() }),
      z.strictObject({ upper: z.string() }),
      {
        decode: (v) => ({ upper: v.raw.toUpperCase() }),
        encode: (v) => ({ raw: v.upper.toLowerCase() }),
      },
    );

    const Complex = z.strictObject({
      arr: z.array(StrictLeaf),
      tup: z.tuple([StrictLeaf], z.strictObject({ rest: z.number() })),
      rec: z.record(z.string(), StrictLeaf),
      union: z.union([
        z.strictObject({ u: z.literal(1) }),
        z.strictObject({ u: z.literal(2) }),
      ]),
      disc: z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('a'), val: z.string() }),
        z.strictObject({ kind: z.literal('b'), count: z.number() }),
      ]),
      xor: z.xor([z.strictObject({ x: z.string() }), z.strictObject({ y: z.number() })]),
      inter: z.intersection(
        z.strictObject({ left: z.string() }),
        z.strictObject({ right: z.number() }),
      ),
      opt: StrictLeaf.optional(),
      exactOpt: z.exactOptional(StrictLeaf),
      nul: StrictLeaf.nullable(),
      nonOpt: z.nonoptional(StrictLeaf.optional()),
      def: StrictLeaf.default({ a: 'default' }),
      prefault: z.prefault(StrictLeaf, { a: 'pre' }),
      caught: StrictLeaf.catch({ a: 'caught' }),
      ro: StrictLeaf.readonly(),
      succ: z.success(StrictLeaf),
      transformed: StrictLeaf.transform((v) => `${v.a}!`),
      preprocessed: z.preprocess((v) => v, StrictLeaf),
      codec: StrictCodec,
      loose: LooseBag,
      catchall: CatchallStrict,
      refined: RefinedStrict,
    });

    const relaxed = forgivingResponseSchema(Complex);
    expect(forgivingResponseSchema(Complex)).toBe(relaxed);

    const parsed = z.safeParse(relaxed, {
      topExtra: true,
      arr: [{ a: '1', extra: 1 }],
      tup: [
        { a: 't', extra: 2 },
        { rest: 9, extra: 3 },
      ],
      rec: { k: { a: 'r', extra: 4 } },
      union: { u: 2, extra: 5 },
      disc: { kind: 'a', val: 'hi', extra: 6 },
      xor: { x: 'only-x', extra: 7 },
      inter: { left: 'L', right: 42, extra: 8 },
      opt: { a: 'o', extra: 9 },
      exactOpt: { a: 'eo', extra: 10 },
      nul: { a: 'n', extra: 11 },
      nonOpt: { a: 'no', extra: 12 },
      def: { a: 'd', extra: 13 },
      prefault: { a: 'p', extra: 14 },
      caught: { a: 'c', extra: 15 },
      ro: { a: 'ro', extra: 16 },
      succ: { a: 's', extra: 17 },
      transformed: { a: 'tr', extra: 18 },
      preprocessed: { a: 'pp', extra: 19 },
      codec: { raw: 'abc', extra: 20 },
      loose: { keep: 7, preserved: 'stay' },
      catchall: { id: 'c1', dyn: { ok: true, extra: 21 } },
      refined: { n: 5, extra: 22 },
    });

    expect(parsed.success).toBe(true);
    if (!parsed.success) throw parsed.error;
    expect(parsed.data).toEqual({
      arr: [{ a: '1' }],
      tup: [{ a: 't' }, { rest: 9 }],
      rec: { k: { a: 'r' } },
      union: { u: 2 },
      disc: { kind: 'a', val: 'hi' },
      xor: { x: 'only-x' },
      inter: { left: 'L', right: 42 },
      opt: { a: 'o' },
      exactOpt: { a: 'eo' },
      nul: { a: 'n' },
      nonOpt: { a: 'no' },
      def: { a: 'd' },
      prefault: { a: 'p' },
      caught: { a: 'c' },
      ro: { a: 'ro' },
      succ: true,
      transformed: 'tr!',
      preprocessed: { a: 'pp' },
      codec: { upper: 'ABC' },
      loose: { keep: 7, preserved: 'stay' },
      catchall: { id: 'c1', dyn: { ok: true } },
      refined: { n: 5 },
    });

    // Refinement and catchall value validation stay strict.
    expect(
      z.safeParse(forgivingResponseSchema(RefinedStrict), { n: 0, extra: 1 }).success,
    ).toBe(false);
    expect(
      z.safeParse(forgivingResponseSchema(CatchallStrict), {
        id: 'c1',
        dyn: { ok: 'not-bool' },
      }).success,
    ).toBe(false);

    // Original strict schema was never mutated.
    expect(StrictLeaf.safeParse({ a: '1', extra: 1 }).success).toBe(false);

    // Map and Set schemas relax both key and value objects.
    const MapAndSet = z.strictObject({
      entries: z.map(
        z.strictObject({ k: z.string() }),
        z.strictObject({ v: z.number() }),
      ),
      items: z.set(z.strictObject({ s: z.string() })),
    });
    const mapResult = z.safeParse(forgivingResponseSchema(MapAndSet), {
      extra: 1,
      entries: new Map([
        [
          { k: 'a', extraK: 1 },
          { v: 2, extraV: 2 },
        ],
      ]),
      items: new Set([{ s: 'x', extraS: 3 }]),
    });
    expect(mapResult.success).toBe(true);
    if (!mapResult.success) throw mapResult.error;
    const read = shaped(
      mapResult.data,
      z.object({ entries: z.instanceof(Map), items: z.instanceof(Set) }),
    );
    expect([...read.entries.entries()]).toEqual([[{ k: 'a' }, { v: 2 }]]);
    expect([...read.items.values()]).toEqual([{ s: 'x' }]);
  });

  test('relaxes z.lazy before and after the original schema has been parsed (clears _cachedInner)', () => {
    interface TreeNode {
      id: string;
      children?: TreeNode[];
    }
    const Tree: z.ZodType<TreeNode> = z.lazy(() =>
      z.strictObject({
        id: z.string(),
        children: z.array(Tree).optional(),
      }),
    );

    const payload = {
      id: 'root',
      addedRoot: true,
      children: [{ id: 'child', addedChild: 42 }],
    };

    // Case 1: relaxed BEFORE original is ever parsed.
    const freshTree: z.ZodType<TreeNode> = z.lazy(() =>
      z.strictObject({
        id: z.string(),
        children: z.array(freshTree).optional(),
      }),
    );
    const beforePreParse = z.safeParse(forgivingResponseSchema(freshTree), payload);
    expect(beforePreParse.success).toBe(true);
    if (beforePreParse.success) {
      expect(beforePreParse.data).toEqual({ id: 'root', children: [{ id: 'child' }] });
    }
    expect(freshTree.safeParse(payload).success).toBe(false);

    // Case 2: original parsed FIRST (populating `$ZodLazy.def._cachedInner`), then relaxed.
    expect(Tree.safeParse({ id: 'ok' }).success).toBe(true);
    expect(Tree.safeParse(payload).success).toBe(false);
    const afterPreParse = z.safeParse(forgivingResponseSchema(Tree), payload);
    expect(afterPreParse.success).toBe(true);
    if (afterPreParse.success) {
      expect(afterPreParse.data).toEqual({ id: 'root', children: [{ id: 'child' }] });
    }
    // Original remains strict after relaxation.
    expect(Tree.safeParse(payload).success).toBe(false);
  });

  test('relaxes direct and mutual getter-recursive Zod v4 objects both before and after pre-freeze', () => {
    const Direct = z.strictObject({
      name: z.string(),
      get next(): z.ZodOptional<typeof Direct> {
        return Direct.optional();
      },
    });

    // Pre-freeze `Direct.def.shape` by running a strict parse first.
    expect(Direct.safeParse({ name: 'a', next: { name: 'b' } }).success).toBe(true);
    expect(Direct.safeParse({ name: 'a', added: 1 }).success).toBe(false);

    const directParsed = z.safeParse(forgivingResponseSchema(Direct), {
      name: 'a',
      added1: true,
      next: { name: 'b', added2: true, next: { name: 'c', added3: true } },
    });
    expect(directParsed.success).toBe(true);
    if (directParsed.success) {
      expect(directParsed.data).toEqual({
        name: 'a',
        next: { name: 'b', next: { name: 'c' } },
      });
    }
    expect(Direct.safeParse({ name: 'a', added: 1 }).success).toBe(false);

    // Mutual recursion (A <-> B) before and after pre-freeze.
    const MutualA = z.strictObject({
      a: z.string(),
      get b(): z.ZodOptional<typeof MutualB> {
        return MutualB.optional();
      },
    });
    const MutualB = z.strictObject({
      b: z.number(),
      get a(): z.ZodOptional<typeof MutualA> {
        return MutualA.optional();
      },
    });

    const mutualPayload = {
      a: 'one',
      extraA: 1,
      b: { b: 2, extraB: 2, a: { a: 'three', extraA2: 3 } },
    };
    const mutualFresh = z.safeParse(forgivingResponseSchema(MutualA), mutualPayload);
    expect(mutualFresh.success).toBe(true);
    if (mutualFresh.success) {
      expect(mutualFresh.data).toEqual({ a: 'one', b: { b: 2, a: { a: 'three' } } });
    }

    const MutualFrozenA = z.strictObject({
      a: z.string(),
      get b(): z.ZodOptional<typeof MutualFrozenB> {
        return MutualFrozenB.optional();
      },
    });
    const MutualFrozenB = z.strictObject({
      b: z.number(),
      get a(): z.ZodOptional<typeof MutualFrozenA> {
        return MutualFrozenA.optional();
      },
    });
    expect(MutualFrozenA.safeParse({ a: 'one', b: { b: 2 } }).success).toBe(true);
    const mutualAfterFreeze = z.safeParse(
      forgivingResponseSchema(MutualFrozenA),
      mutualPayload,
    );
    expect(mutualAfterFreeze.success).toBe(true);
    if (mutualAfterFreeze.success) {
      expect(mutualAfterFreeze.data).toEqual({
        a: 'one',
        b: { b: 2, a: { a: 'three' } },
      });
    }
    expect(MutualFrozenA.safeParse(mutualPayload).success).toBe(false);
  });
});

describe('createClient & implementRemote — tolerant reading and RESPONSE_CONTRACT_MISMATCH', () => {
  const ItemSchema = z.strictObject({
    a: z.string(),
    status: z.enum(['open', 'closed']).optional(),
  });
  const ManyFieldsSchema = z.strictObject(
    Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`f${i}`, z.number()])),
  );
  const DomainErrors = defineErrors({
    ITEM_LOCKED: { status: 409, message: 'Locked' },
  });

  const contract = defineContract(
    { prefix: 'items' },
    {
      read: {
        method: 'GET',
        path: '/',
        desc: 'Read one item',
        expose: ['HTTP', 'CLI', 'MCP', 'AGENT'],
        tool: { name: 'items_read' },
        output: ItemSchema,
        refuses: [DomainErrors.errors.ITEM_LOCKED],
      },
      many: {
        method: 'GET',
        path: '/many',
        desc: 'Read many fields',
        output: ManyFieldsSchema,
      },
      ping: {
        method: 'POST',
        path: '/ping',
        desc: 'Void ping',
      },
      feed: {
        method: 'GET',
        path: '/feed',
        desc: 'NDJSON stream',
        stream: {
          item: z.strictObject({ seq: z.number(), text: z.string() }),
          format: 'ndjson',
        },
      },
      events: {
        method: 'GET',
        path: '/events',
        desc: 'SSE stream',
        stream: {
          item: z.strictObject({ seq: z.number(), kind: z.enum(['tick', 'done']) }),
          format: 'sse',
        },
      },
    },
  );

  for (const transport of ['http', 'fetch'] as const) {
    describe(`${transport} transport`, () => {
      test('customer repro: accepts { a: "x", added: 1 } on z.strictObject and strips added', async () => {
        const client = makeClient(transport, contract, () =>
          jsonResponse({ a: 'x', added: 1 }),
        );
        const result = await client.read();
        expect(result).toEqual({ a: 'x' });
        expect('added' in result).toBe(false);
      });

      test('real schema mismatch throws non-retryable ApiError(RESPONSE_CONTRACT_MISMATCH) with paths and ZodError cause', async () => {
        const client = makeClient(transport, contract, () =>
          jsonResponse(
            { a: 123, status: 'bogus', added: true },
            { headers: { 'x-request-id': 'req-mismatch-1' } },
          ),
        );
        let caught: unknown;
        try {
          await client.read();
        } catch (err) {
          caught = err;
        }
        expect(ApiError.is(caught)).toBe(true);
        if (!ApiError.is(caught)) throw new Error('expected ApiError');
        expect(caught.code).toBe('RESPONSE_CONTRACT_MISMATCH');
        expect(caught.status).toBe(0);
        expect(caught.retryable).toBe(false);
        expect(caught.cause).toBeInstanceOf(ZodError);
        if (transport === 'fetch') {
          expect(caught.traceId).toBe('req-mismatch-1');
        }
        expect(caught.details).toMatchObject({
          operation: 'items.read',
          responseReceived: true,
        });
        const details = shaped(
          caught.details,
          z.looseObject({
            issues: z.array(z.looseObject({ path: z.string(), code: z.string() })),
          }),
        );
        expect(details.issues.map((i) => i.path).sort()).toEqual(['a', 'status']);

        // `client.read.refusal(err)` recognizes RESPONSE_CONTRACT_MISMATCH as a registered refusal.
        const refusal = client.read.refusal(caught);
        expect(refusal?.code).toBe('RESPONSE_CONTRACT_MISMATCH');
      });

      test('caps details.issues at 20 entries', async () => {
        const client = makeClient(transport, contract, () => jsonResponse({}));
        let caught: unknown;
        try {
          await client.many();
        } catch (err) {
          caught = err;
        }
        expect(ApiError.is(caught)).toBe(true);
        if (!ApiError.is(caught)) throw new Error('expected ApiError');
        expect(caught.code).toBe('RESPONSE_CONTRACT_MISMATCH');
        const details = shaped(
          caught.details,
          z.looseObject({ issues: z.array(z.unknown()) }),
        );
        expect(details.issues).toHaveLength(20);
      });

      test('204 or Content-Length: 0 for endpoint with output throws RESPONSE_CONTRACT_MISMATCH', async () => {
        const client204 = makeClient(
          transport,
          contract,
          () => new Response(null, { status: 204 }),
        );
        await expect(client204.read()).rejects.toMatchObject({
          code: 'RESPONSE_CONTRACT_MISMATCH',
          status: 0,
          retryable: false,
          details: { operation: 'items.read', responseReceived: true },
        });

        const clientEmpty = makeClient(
          transport,
          contract,
          () => new Response('', { status: 200, headers: { 'content-length': '0' } }),
        );
        await expect(clientEmpty.read()).rejects.toMatchObject({
          code: 'RESPONSE_CONTRACT_MISMATCH',
          status: 0,
          retryable: false,
          details: { operation: 'items.read', responseReceived: true },
        });
      });

      test('non-empty body for void endpoint throws RESPONSE_CONTRACT_MISMATCH with operation and traceId', async () => {
        const client = makeClient(transport, contract, () =>
          jsonResponse(
            { unexpected: true },
            { headers: { 'x-request-id': 'req-void-1' } },
          ),
        );
        let caught: unknown;
        try {
          await client.ping();
        } catch (err) {
          caught = err;
        }
        expect(ApiError.is(caught)).toBe(true);
        if (!ApiError.is(caught)) throw new Error('expected ApiError');
        expect(caught.code).toBe('RESPONSE_CONTRACT_MISMATCH');
        expect(caught.status).toBe(0);
        expect(caught.retryable).toBe(false);
        expect(caught.traceId).toBe('req-void-1');
        expect(caught.details).toMatchObject({
          operation: 'items.ping',
          responseReceived: true,
        });
      });

      test('remote 502 RESPONSE_CONTRACT_MISMATCH envelope is preserved untouched', async () => {
        const client = makeClient(transport, contract, () =>
          jsonResponse(
            {
              error: {
                code: 'RESPONSE_CONTRACT_MISMATCH',
                message: 'Upstream hop mismatch',
                retryable: false,
                details: {
                  operation: '/downstream.op',
                  responseReceived: true,
                  issues: [],
                },
              },
            },
            { status: 502, headers: { 'x-request-id': 'req-hop-502' } },
          ),
        );
        let caught: unknown;
        try {
          await client.ping();
        } catch (err) {
          caught = err;
        }
        expect(ApiError.is(caught)).toBe(true);
        if (!ApiError.is(caught)) throw new Error('expected ApiError');
        expect(caught.code).toBe('RESPONSE_CONTRACT_MISMATCH');
        expect(caught.status).toBe(502);
        expect(caught.message).toBe('Upstream hop mismatch');
        expect(caught.retryable).toBe(false);
        expect(caught.details).toMatchObject({ operation: '/downstream.op' });
      });

      test('malformed non-JSON 200 body stays transport UNKNOWN_ERROR', async () => {
        const client = makeClient(
          transport,
          contract,
          () => new Response('<html>oops</html>', { status: 200 }),
        );
        await expect(client.read()).rejects.toMatchObject({
          code: 'UNKNOWN_ERROR',
          status: 0,
        });
      });

      test('NDJSON and SSE streams accept added fields and throw RESPONSE_CONTRACT_MISMATCH on real item mismatch', async () => {
        const ndjsonClient = makeClient(transport, contract, () => {
          const body = [
            JSON.stringify({
              type: 'data',
              data: { seq: 1, text: 'ok', added: 'extra' },
            }),
            JSON.stringify({ type: 'end' }),
          ].join('\n');
          return new Response(`${body}\n`, {
            status: 200,
            headers: { 'content-type': 'application/x-ndjson' },
          });
        });
        const ndjsonItems: Array<{ seq: number; text: string }> = [];
        for await (const item of await ndjsonClient.feed()) ndjsonItems.push(item);
        expect(ndjsonItems).toEqual([{ seq: 1, text: 'ok' }]);

        const sseClient = makeClient(transport, contract, () => {
          const body = [
            `data: ${JSON.stringify({ type: 'data', data: { seq: 1, kind: 'tick', added: 99 } })}`,
            '',
            `data: ${JSON.stringify({ type: 'end' })}`,
            '',
          ].join('\n');
          return new Response(body, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          });
        });
        const sseItems: Array<{ seq: number; kind: string }> = [];
        for await (const item of await sseClient.events()) sseItems.push(item);
        expect(sseItems).toEqual([{ seq: 1, kind: 'tick' }]);

        const badStreamClient = makeClient(transport, contract, () => {
          const body = `${JSON.stringify({ type: 'data', data: { seq: 'not-a-number', text: 'bad' } })}\n`;
          return new Response(body, {
            status: 200,
            headers: {
              'content-type': 'application/x-ndjson',
              'x-request-id': 'req-stream-1',
            },
          });
        });
        const badStream = await badStreamClient.feed();
        let caught: unknown;
        try {
          await badStream.next();
        } catch (err) {
          caught = err;
        }
        expect(ApiError.is(caught)).toBe(true);
        if (!ApiError.is(caught)) throw new Error('expected ApiError');
        expect(caught.code).toBe('RESPONSE_CONTRACT_MISMATCH');
        expect(caught.status).toBe(0);
        expect(caught.retryable).toBe(false);
        expect(caught.traceId).toBe('req-stream-1');
        expect(caught.cause).toBeInstanceOf(ZodError);
        expect(caught.details).toMatchObject({
          operation: 'items.feed',
          responseReceived: true,
        });
      });
    });
  }

  test('implementRemote + createToolInvoker (CLI, MCP, AGENT) and createHandler (with and without createErrorHook)', async () => {
    expect(STITCH_ERROR_STATUS.RESPONSE_CONTRACT_MISMATCH).toBe(502);

    // 1. Extra field succeeds through implementRemote + CLI invoker.
    const okHttp = createHttpClient({
      baseUrl: 'http://remote.test',
      fetch: makeFetch(() => jsonResponse({ a: 'x', added: 1 })),
      retry: { limit: 0 },
    });
    const okInvoker = createToolInvoker(implementRemote(contract, okHttp), {
      transport: 'CLI',
      access: { open: 'remote' },
    });
    const okOut = await okInvoker.invoke('items_read', {});
    expect(okOut).toEqual({ ok: true, data: { a: 'x' } });

    // 2. Real mismatch through CLI, MCP, and AGENT invokers gives RESPONSE_CONTRACT_MISMATCH (or mapped), retryable: false, never internal_error.
    const badHttp = createHttpClient({
      baseUrl: 'http://remote.test',
      fetch: makeFetch(() => jsonResponse({ a: 42 })),
      retry: { limit: 0 },
    });
    const remoteService = implementRemote(contract, badHttp);
    for (const transport of ['CLI', 'MCP', 'AGENT'] as const) {
      const invoker = createToolInvoker(remoteService, {
        transport,
        access: { open: 'remote' },
        errors: {
          codeMap: { RESPONSE_CONTRACT_MISMATCH: 'answer_mismatch' },
        },
      });
      const res = await invoker.invoke('items_read', {});
      expect(res.ok).toBe(false);
      if (res.ok) throw new Error('expected failure');
      expect(res.code).toBe('answer_mismatch');
      expect(res.retryable).toBe(false);
      expect(res.details).toMatchObject({
        operation: 'items.read',
        responseReceived: true,
      });
    }

    // 3. Proxied via createHandler without createErrorHook: 502, RESPONSE_CONTRACT_MISMATCH, retryable: false, no cause leaked.
    const plainProxy = createHandler({ services: [remoteService] });
    const plainRes = await plainProxy(new Request('http://proxy.test/items'));
    expect(plainRes.status).toBe(502);
    const plainBody = await plainRes.json();
    expect(plainBody).toMatchObject({
      error: {
        code: 'RESPONSE_CONTRACT_MISMATCH',
        retryable: false,
        details: {
          operation: 'items.read',
          responseReceived: true,
        },
      },
    });
    expect(JSON.stringify(plainBody)).not.toContain('"cause"');

    // 4. Proxied via createHandler with createErrorHook: codeMap maps RESPONSE_CONTRACT_MISMATCH and preserves 502.
    const seenRaw: unknown[] = [];
    const hookedProxy = createHandler({
      services: [remoteService],
      hooks: {
        onError: createErrorHook({
          codeMap: { RESPONSE_CONTRACT_MISMATCH: 'upstream_contract_mismatch' },
          onError: (raw) => {
            seenRaw.push(raw);
          },
          render: (info) => ({
            ok: false,
            code: info.code,
            details: info.details,
          }),
        }),
      },
    });
    const hookedRes = await hookedProxy(new Request('http://proxy.test/items'));
    expect(hookedRes.status).toBe(502);
    expect(await hookedRes.json()).toMatchObject({
      ok: false,
      code: 'upstream_contract_mismatch',
      details: {
        operation: 'items.read',
        responseReceived: true,
      },
    });
    expect(seenRaw).toHaveLength(1);
    expect(seenRaw[0]).toMatchObject({
      code: 'RESPONSE_CONTRACT_MISMATCH',
      status: 502,
      retryable: false,
    });
  });

  test('negative control: server handler with the same z.strictObject contract still refuses extra keys (both unary and stream)', async () => {
    const server = createHandler({
      services: [
        implement(contract, {
          read: () => ({ a: 'x', leaked: 'secret' }),
          many: () => ({}),
          ping: () => undefined,
          feed: async function* () {
            yield { seq: 1, text: 'ok', leaked: 'secret' };
          },
          events: async function* () {
            yield { seq: 1, kind: 'done' as const };
          },
        }),
      ],
    });

    // Unary strict server rejects extra field with 500 INTERNAL_SERVER_ERROR.
    const unaryRes = await server(new Request('http://strict.test/items'));
    expect(unaryRes.status).toBe(500);
    expect(await unaryRes.json()).toMatchObject({
      error: { code: 'INTERNAL_SERVER_ERROR' },
    });

    // Stream strict server rejects extra field with STREAM_ITEM_INVALID frame, received by client as STREAM_ITEM_INVALID.
    const client = createClient(contract, {
      baseUrl: 'http://strict.test',
      fetch: makeFetch((req) => server(req)),
      retry: { limit: 0 },
    });
    const streamIter = await client.feed();
    await expect(streamIter.next()).rejects.toMatchObject({
      code: 'STREAM_ITEM_INVALID',
    });
  });
});
