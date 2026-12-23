/**
 * Regression suite for browser-safe HTTP body retries and zero-clone non-retriable
 * requests in `createRetryAwareFetch` and `createHttpClient`.
 */
import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { z } from 'zod';
import { createClient } from '../src/browser/client';
import { createHttpClient } from '../src/browser/http';
import type { ClientFetch } from '../src/browser/transport';
import type { UploadProgress } from '../src/contract/client-types';
import { defineContract } from '../src/entrypoints/contract';
import { DEADLINE_BUDGET_HEADER } from '../src/internal/deadline-budget';

const contract = defineContract(
  { prefix: 'api' },
  {
    echo: {
      method: 'POST',
      path: '/echo',
      desc: 'Non-idempotent write',
      input: z.object({ a: z.number() }),
      output: z.object({ body: z.string(), contentLength: z.string().nullable() }),
    },
    push: {
      method: 'POST',
      path: '/echo',
      desc: 'Idempotent write',
      idempotent: true,
      input: z.object({ a: z.number() }),
      output: z.object({ body: z.string(), contentLength: z.string().nullable() }),
    },
    claim: {
      method: 'GET',
      path: '/read',
      desc: 'GET declared as a write',
      effect: 'write',
      output: z.object({ ok: z.boolean() }),
    },
    read: {
      method: 'GET',
      path: '/read',
      desc: 'Idempotent read',
      output: z.object({ ok: z.boolean() }),
    },
  },
);

const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/api/read') return Response.json({ ok: true });
    if (url.pathname === '/api/echo') {
      return Response.json({
        body: await request.text(),
        contentLength: request.headers.get('content-length'),
        deadline: request.headers.get(DEADLINE_BUDGET_HEADER),
      });
    }
    if (url.pathname === '/api/upload') {
      const contentType = request.headers.get('content-type') ?? '';
      const raw = await request.arrayBuffer();
      const form = await new Response(raw, {
        headers: { 'content-type': contentType },
      }).formData();
      const file = form.get('file');
      return Response.json({
        name: form.get('name'),
        fileText: file instanceof Blob ? await file.text() : null,
        bytes: raw.byteLength,
      });
    }
    return new Response('not found', { status: 404 });
  },
});

const origin = `http://127.0.0.1:${server.port}`;
const baseUrl = `${origin}/api`;
afterAll(async () => {
  await server.stop(true);
});

describe('createHttpClient body retry materialization', () => {
  test('idempotent POST retries JSON and FormData as concrete ArrayBuffer bytes without stream or duplex', async () => {
    const observedRetries: Array<{
      hasDuplex: boolean;
      isStream: boolean;
      isArrayBuffer: boolean;
      hasSignal: boolean;
    }> = [];
    const makeFlaky = (): ClientFetch => {
      let calls = 0;
      return (input, init) => {
        calls += 1;
        if (calls === 1) return Promise.reject(new TypeError('Failed to fetch'));
        observedRetries.push({
          hasDuplex: init !== undefined && 'duplex' in init,
          isStream: init?.body instanceof ReadableStream,
          isArrayBuffer: init?.body instanceof ArrayBuffer,
          hasSignal: init?.signal instanceof AbortSignal,
        });
        return fetch(input, init);
      };
    };

    const jsonHttp = createHttpClient({
      baseUrl,
      credentials: 'omit',
      propagateDeadline: true,
      fetch: makeFlaky(),
    });
    const jsonReply = await jsonHttp.post<{
      body: string;
      contentLength: string | null;
      deadline: string | null;
    }>('/echo', { a: 1 }, { idempotent: true });
    expect(jsonReply.body).toBe('{"a":1}');
    expect(jsonReply.contentLength).toBe('7');
    expect(Number(jsonReply.deadline)).toBeGreaterThan(0);

    const form = new FormData();
    form.append('name', 'sync-batch');
    form.append('file', new File(['hello-retry'], 'batch.txt', { type: 'text/plain' }));
    const formHttp = createHttpClient({
      baseUrl,
      credentials: 'omit',
      fetch: makeFlaky(),
    });
    const formReply = await formHttp.post<{
      name: string | null;
      fileText: string | null;
      bytes: number;
    }>('/upload', form, { idempotent: true });
    expect(formReply.name).toBe('sync-batch');
    expect(formReply.fileText).toBe('hello-retry');
    expect(formReply.bytes).toBeGreaterThan(0);

    expect(observedRetries).toEqual([
      { hasDuplex: false, isStream: false, isArrayBuffer: true, hasSignal: true },
      { hasDuplex: false, isStream: false, isArrayBuffer: true, hasSignal: true },
    ]);

    // Two consecutive network failures (3rd attempt succeeds): reading attempt 2 must not corrupt attempt 3.
    let multiCalls = 0;
    const twoFailures: ClientFetch = (input, init) => {
      multiCalls += 1;
      if (multiCalls <= 2) return Promise.reject(new TypeError('Failed to fetch'));
      return fetch(input, init);
    };
    const multiHttp = createHttpClient({
      baseUrl,
      credentials: 'omit',
      fetch: twoFailures,
    });
    const multiReply = await multiHttp.post<{ body: string }>(
      '/echo',
      { third: true },
      { idempotent: true },
    );
    expect(multiCalls).toBe(3);
    expect(multiReply.body).toBe('{"third":true}');
  });

  test('idempotent POST with onUploadProgress resets attempt count and delivers JSON and FormData on retry', async () => {
    const runProgressRetry = async (
      path: '/echo' | '/upload',
      payload: unknown,
    ): Promise<{
      reply: Record<string, unknown>;
      events: UploadProgress[];
      calls: number;
    }> => {
      let calls = 0;
      const flaky: ClientFetch = (input, init) => {
        calls += 1;
        if (calls === 1) return Promise.reject(new TypeError('Failed to fetch'));
        return fetch(input, init);
      };
      const events: UploadProgress[] = [];
      const http = createHttpClient({ baseUrl, credentials: 'omit', fetch: flaky });
      const reply = await http.post<Record<string, unknown>>(path, payload, {
        idempotent: true,
        onUploadProgress: (progress) => events.push(progress),
      });
      return { reply, events, calls };
    };

    const json = await runProgressRetry('/echo', { text: 'retry-progress' });
    expect(json.calls).toBe(2);
    expect(json.reply.body).toBe('{"text":"retry-progress"}');
    expect(
      json.events.some((event) => event.attempt === 2 && event.sentBytes === 0),
    ).toBe(true);
    expect(json.events.at(-1)).toMatchObject({
      attempt: 2,
      sentBytes: '{"text":"retry-progress"}'.length,
      totalBytes: '{"text":"retry-progress"}'.length,
    });

    const fd = new FormData();
    fd.append('name', 'progress-form');
    fd.append('file', new File(['retry-file-bytes'], 'part.txt', { type: 'text/plain' }));
    const form = await runProgressRetry('/upload', fd);
    expect(form.calls).toBe(2);
    expect(form.reply.name).toBe('progress-form');
    expect(form.reply.fileText).toBe('retry-file-bytes');
    const lastForm = form.events.at(-1);
    expect(lastForm?.attempt).toBe(2);
    expect(lastForm?.sentBytes).toBe(lastForm?.totalBytes);
    expect(lastForm?.totalBytes).toBeGreaterThan(0);
  });

  test('non-retriable calls pass retry.limit = 0 so Ky never calls Request.prototype.clone', async () => {
    const cloneSpy = spyOn(Request.prototype, 'clone');
    try {
      const http = createHttpClient({ baseUrl, credentials: 'omit' });
      const api = createClient(
        contract,
        createHttpClient({ baseUrl: origin, credentials: 'omit' }),
      );

      cloneSpy.mockClear();
      await http.post('/echo', { a: 1 });
      await http.put('/echo', { a: 2 });
      await http.patch('/echo', { a: 3 });
      await http.delete('/read');
      await http.get('/read', { idempotent: false });
      await http.head('/read', { idempotent: false, responseType: 'void' });
      await api.echo({ a: 4 });
      await api.claim();
      expect(cloneSpy).toHaveBeenCalledTimes(0);

      // Configured `limit: 0` stays zero-clone even when `idempotent: true`.
      const noRetryHttp = createHttpClient({
        baseUrl,
        credentials: 'omit',
        retry: { limit: 0 },
      });
      await noRetryHttp.post('/echo', { a: 5 }, { idempotent: true });
      await noRetryHttp.get('/read');
      expect(cloneSpy).toHaveBeenCalledTimes(0);

      // Empty `retry.methods` also disables cloning on GET.
      const emptyMethodsHttp = createHttpClient({
        baseUrl,
        credentials: 'omit',
        retry: { methods: [] },
      });
      await emptyMethodsHttp.get('/read');
      expect(cloneSpy).toHaveBeenCalledTimes(0);

      // Retriable calls (`GET` and `idempotent: true` `POST`) still clone for retry safety.
      await api.read();
      expect(cloneSpy.mock.calls.length).toBeGreaterThan(0);
      cloneSpy.mockClear();
      await api.push({ a: 6 });
      expect(cloneSpy.mock.calls.length).toBeGreaterThan(0);
    } finally {
      cloneSpy.mockRestore();
    }
  });

  test('retry.methods is case-insensitive and snapshotted at client creation', async () => {
    const methods = ['POST'];
    let calls = 0;
    const flaky: ClientFetch = (input, init) => {
      calls += 1;
      if (calls === 1) return Promise.reject(new TypeError('Failed to fetch'));
      return fetch(input, init);
    };
    const http = createHttpClient({
      baseUrl,
      credentials: 'omit',
      retry: { limit: 1, methods },
      fetch: flaky,
    });
    // Mutating the caller's array after construction must not disable retries.
    methods.pop();
    const reply = await http.post<{ body: string }>('/echo', { ok: true });
    expect(reply.body).toBe('{"ok":true}');
    expect(calls).toBe(2);
  });

  test('createHttpClient validates config.retry upfront even for non-retriable POST calls', () => {
    for (const limit of [-1, Number.NaN, 1.5, Number.POSITIVE_INFINITY]) {
      expect(() => createHttpClient({ baseUrl, retry: { limit } })).toThrow(
        'retry.limit',
      );
    }
    const callWith = (retry: unknown) => () =>
      Reflect.apply(createHttpClient, undefined, [{ baseUrl, retry }]);
    expect(callWith({ methods: 'post' })).toThrow('retry.methods');
    expect(callWith({ methods: [123] })).toThrow('retry.methods');
    expect(callWith({ statusCodes: [503.5] })).toThrow('retry.statusCodes');
    expect(callWith({ statusCodes: ['503'] })).toThrow('retry.statusCodes');
    expect(callWith(null)).toThrow('retry must be an object');
    expect(callWith([])).toThrow('retry must be an object');
    expect(callWith(2)).toThrow('retry must be an object');
    expect(callWith('fast')).toThrow('retry must be an object');
  });
});
