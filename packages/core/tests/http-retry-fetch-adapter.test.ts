/**
 * Direct unit and runtime-edge tests for `createRetryAwareFetch`: init overrides,
 * duplex stripping, chunk concatenation, abort cancellation, Bun unix sockets,
 * and non-Streams `whatwg-fetch` polyfills.
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error -- whatwg-fetch ships Flow types without TypeScript declarations.
import * as rnFetch from 'whatwg-fetch';
import { createHttpClient } from '../src/browser/http';
import { createRetryAwareFetch } from '../src/browser/http-fetch';
import type { ClientFetch } from '../src/browser/transport';

describe('createRetryAwareFetch edge cases', () => {
  test('honors init overrides, strips inherited duplex, and handles empty/null bodies and chunks', async () => {
    const seen: Array<{ input: string | URL | Request; init: RequestInit | undefined }> =
      [];
    const spy: ClientFetch = async (input, init) => {
      seen.push({ input, init });
      return new Response('ok');
    };

    // 1. init.headers / init.signal win; inherited duplex stripped when init.body is omitted.
    const retry = createRetryAwareFetch(spy);
    const req1 = new Request('http://example.invalid/a', {
      method: 'POST',
      body: 'original',
    });
    await retry(req1);
    const customAbort = new AbortController();
    const initWithDuplex: RequestInit & { duplex: 'half' } = {
      headers: { 'x-override': 'yes' },
      signal: customAbort.signal,
      duplex: 'half',
    };
    await retry(req1, initWithDuplex);
    expect(seen[1]?.input).toBe(req1.url);
    expect(new Headers(seen[1]?.init?.headers).get('x-override')).toBe('yes');
    expect(seen[1]?.init?.signal).toBe(customAbort.signal);
    expect(seen[1]?.init !== undefined && 'duplex' in seen[1].init).toBe(false);
    const body1 = seen[1]?.init?.body;
    expect(body1).toBeInstanceOf(ArrayBuffer);
    if (body1 instanceof ArrayBuffer) {
      expect(new TextDecoder().decode(body1)).toBe('original');
    }

    // 2. Explicit init.body is preserved together with explicit init.duplex, method, and credentials.
    const req2 = new Request('http://example.invalid/b', {
      method: 'POST',
      credentials: 'omit',
      body: 'old',
    });
    const explicitInit: RequestInit & { duplex: 'half' } = {
      method: 'PUT',
      credentials: 'include',
      body: 'override-body',
      duplex: 'half',
    };
    await retry(req2, explicitInit);
    expect(seen[2]?.init?.method).toBe('PUT');
    expect(seen[2]?.init?.credentials).toBe('include');
    expect(seen[2]?.init?.body).toBe('override-body');
    expect(seen[2]?.init !== undefined && Reflect.get(seen[2].init, 'duplex')).toBe(
      'half',
    );

    // 3. Explicit init.signal: null exercises the no-signal arrayBuffer fallback.
    const nullSignalReq = new Request('http://example.invalid/nosig', {
      method: 'POST',
      body: 'no-signal-body',
    });
    await retry(nullSignalReq, { signal: null });
    expect(seen[3]?.init?.signal).toBeNull();
    const bodyNoSig = seen[3]?.init?.body;
    expect(bodyNoSig).toBeInstanceOf(ArrayBuffer);
    if (bodyNoSig instanceof ArrayBuffer) {
      expect(new TextDecoder().decode(bodyNoSig)).toBe('no-signal-body');
    }

    // 4. Empty string body materializes ArrayBuffer(0); GET null body stays synchronous without body.
    const emptyReq = new Request('http://example.invalid/empty', {
      method: 'POST',
      body: '',
    });
    await retry(emptyReq);
    const body3 = seen[4]?.init?.body;
    expect(body3).toBeInstanceOf(ArrayBuffer);
    if (body3 instanceof ArrayBuffer) {
      expect(body3.byteLength).toBe(0);
    }

    const getReq = new Request('http://example.invalid/get', { method: 'GET' });
    await retry(getReq);
    expect(seen[5]?.init?.body).toBeUndefined();
    expect(seen[5]?.init?.signal).toBe(getReq.signal);

    // 5. Sliced single-chunk view and multi-chunk ReadableStream concatenate to exact bytes.
    const slicedView = new Uint8Array([99, 65, 66, 99]).subarray(1, 3);
    const slicedReq = new Request('http://example.invalid/sliced', {
      method: 'POST',
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(slicedView);
          controller.close();
        },
      }),
    });
    await retry(slicedReq);
    const slicedBody = seen[6]?.init?.body;
    expect(slicedBody).toBeInstanceOf(ArrayBuffer);
    if (slicedBody instanceof ArrayBuffer) {
      expect(new TextDecoder().decode(slicedBody)).toBe('AB');
    }

    const encoder = new TextEncoder();
    const multiReq = new Request('http://example.invalid/multi', {
      method: 'POST',
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('part-1-'));
          controller.enqueue(encoder.encode('part-2-'));
          controller.enqueue(encoder.encode('part-3'));
          controller.close();
        },
      }),
    });
    await retry(multiReq);
    const multiBody = seen[7]?.init?.body;
    expect(multiBody).toBeInstanceOf(ArrayBuffer);
    if (multiBody instanceof ArrayBuffer) {
      expect(new TextDecoder().decode(multiBody)).toBe('part-1-part-2-part-3');
    }
  });

  test('skips reading pre-aborted bodies and cancels stalled streams on mid-read abort', async () => {
    const seen: Array<{ input: string | URL | Request; init: RequestInit | undefined }> =
      [];
    const retry = createRetryAwareFetch(async (input, init) => {
      seen.push({ input, init });
      return new Response('ok');
    });
    await retry(new Request('http://example.invalid/warmup'));

    const preAborted = new AbortController();
    preAborted.abort(new Error('pre-aborted'));
    const hanging = new Request('http://example.invalid/hang', {
      method: 'POST',
      body: new ReadableStream({
        start() {
          // Intentionally left open to prove pre-aborted retries never await body reads.
        },
      }),
      signal: preAborted.signal,
    });
    await retry(hanging);
    expect(seen[1]?.init?.signal).toBe(preAborted.signal);
    expect(seen[1]?.init?.body).toBeUndefined();

    const midAbort = new AbortController();
    let cancelled = false;
    const slow = new Request('http://example.invalid/slow', {
      method: 'POST',
      body: new ReadableStream({
        start() {
          // Intentionally left open to exercise mid-read abort cancellation.
        },
        cancel() {
          cancelled = true;
        },
      }),
      signal: midAbort.signal,
    });
    const pending = retry(slow);
    setTimeout(() => midAbort.abort(new Error('mid-read-abort')), 10);
    await expect(pending).rejects.toThrow('mid-read-abort');
    expect(cancelled).toBe(true);
  });

  test('Bun unix socket sends JSON and FormData retries as concrete bytes without duplex', async () => {
    const unixInits: Array<RequestInit | undefined> = [];
    const unixFetch = createRetryAwareFetch(async (_input, init) => {
      unixInits.push(init);
      return new Response('ok');
    }, '/tmp/control-unused.sock');
    await unixFetch(
      new Request('http://localhost/echo', { method: 'POST', body: '{"unix":1}' }),
    );
    expect(unixInits[0]?.body).toBeInstanceOf(ArrayBuffer);
    expect(unixInits[0] !== undefined && 'duplex' in unixInits[0]).toBe(false);
    expect(unixInits[0] !== undefined && Reflect.get(unixInits[0], 'unix')).toBe(
      '/tmp/control-unused.sock',
    );

    const dir = mkdtempSync(join(tmpdir(), 'sk-unix-retry-body-'));
    const socketPath = join(dir, 'api.sock');
    let hits = 0;
    const unixServer = Bun.serve({
      unix: socketPath,
      async fetch(request) {
        hits += 1;
        const body = await request.text();
        if (hits === 1) return new Response('busy', { status: 503 });
        return Response.json({
          body,
          contentType: request.headers.get('content-type'),
        });
      },
    });
    try {
      const http = createHttpClient({
        baseUrl: 'http://localhost',
        unix: socketPath,
        retry: { limit: 1, methods: ['post'], statusCodes: [503] },
      });
      const res = await http.post<{ body: string; contentType: string | null }>('/echo', {
        unix: 1,
      });
      expect(hits).toBe(2);
      expect(res.body).toBe('{"unix":1}');
      expect(res.contentType).toContain('application/json');

      hits = 0;
      const fd = new FormData();
      fd.append('k', 'unix-form');
      const formRes = await http.post<{ body: string; contentType: string | null }>(
        '/upload',
        fd,
      );
      expect(hits).toBe(2);
      expect(formRes.contentType).toMatch(/^multipart\/form-data; boundary=/);
      expect(formRes.body).toContain('unix-form');
    } finally {
      await unixServer.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('non-Streams whatwg-fetch Request (body === undefined) forwards JSON and FormData on retry', async () => {
    const SavedRequest = globalThis.Request;
    const seen: unknown[] = [];
    const transport: ClientFetch = async (input) => {
      seen.push(input);
      return new Response('ok');
    };
    try {
      // Temporarily expose the real whatwg-fetch Request constructor as globalThis.Request
      // so `input instanceof Request` matches a React Native runtime.
      globalThis.Request = rnFetch.Request;
      const jsonReq = new rnFetch.Request('http://bridge.invalid/json', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"rn":1}',
      });
      expect(jsonReq.body).toBeUndefined();
      const retryJson = createRetryAwareFetch(transport);
      await retryJson(jsonReq);
      await retryJson(jsonReq);
      expect(seen[1]).toBe(jsonReq);
      expect(await jsonReq.text()).toBe('{"rn":1}');

      const fd = new FormData();
      fd.append('field', 'rn-form');
      const formReq = new rnFetch.Request('http://bridge.invalid/form', {
        method: 'POST',
        body: fd,
      });
      expect(formReq.body).toBeUndefined();
      const retryForm = createRetryAwareFetch(transport);
      await retryForm(formReq);
      await retryForm(formReq);
      expect(seen[3]).toBe(formReq);
    } finally {
      globalThis.Request = SavedRequest;
    }
  });
});
