/**
 * When `observability.request.includePayload` reads a request body: only once the request is
 * admitted — after `onRequest` for a raw route, after `authorize` and a group's `authorize` for an
 * endpoint — and only under a JSON media type. A refused, unrouted or non-JSON request is still
 * recorded, without a payload, and its body is never cloned or pulled for the record.
 */
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { defineContract, forbidden, unauthorized } from '../src/entrypoints/contract';
import { createObservability, type RequestEvent } from '../src/entrypoints/observability';
import { createHandler, type HandlerConfig, implement } from '../src/entrypoints/server';

const ID = '550e8400-e29b-41d4-a716-446655440000';

const contract = defineContract(
  { prefix: 'items', scope: 'private' },
  {
    create: {
      method: 'POST',
      path: '/:id',
      desc: 'Create item',
      params: z.object({ id: z.uuid() }),
      input: z.object({ name: z.string(), token: z.string().optional() }),
      output: z.object({ name: z.string() }),
    },
    upload: {
      method: 'POST',
      path: '/:id/upload',
      desc: 'Upload a file',
      params: z.object({ id: z.uuid() }),
      input: z.object({ title: z.string() }),
      output: z.object({ size: z.number() }),
      multipart: { files: { file: {} } },
    },
    beacon: {
      method: 'POST',
      path: '/:id/beacon',
      desc: 'Track under text/plain',
      params: z.object({ id: z.uuid() }),
      input: z.object({ name: z.string() }),
      output: z.object({ name: z.string() }),
      safelistedBody: true,
    },
  },
);

const service = implement(contract, {
  create: ({ input }) => ({ name: input.name }),
  upload: ({ files }) => ({ size: files.file.size }),
  beacon: ({ input }) => ({ name: input.name }),
});

/** Counts the clones the framework takes of this request. */
class CloneProbeRequest extends Request {
  clones = 0;

  override clone(): Request {
    this.clones += 1;
    return super.clone();
  }
}

/** A JSON POST whose body stream reports whether anything pulled a chunk from it. */
function probedPost(
  path: string,
  headers: Record<string, string> = { 'content-type': 'application/json' },
  method = 'POST',
): { request: CloneProbeRequest; pulled: () => boolean } {
  let pulled = false;
  const bytes = new TextEncoder().encode(JSON.stringify({ name: 'secret', token: 't' }));
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pulled = true;
        controller.enqueue(bytes);
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  const request = new CloneProbeRequest(`http://localhost${path}`, {
    method,
    headers,
    body,
  });
  return { request, pulled: () => pulled };
}

function audited(
  config: Omit<HandlerConfig, 'observability'>,
  request: { payloadMaxBytes?: number } = {},
) {
  const events: RequestEvent[] = [];
  const observability = createObservability({
    request: {
      write: (event) => void events.push(event),
      includePayload: true,
      ...request,
    },
  });
  const handler = createHandler({ ...config, observability: observability.request });
  return { events, handler, flush: () => observability.flush() };
}

/** A refused request: its answer, an untouched body, and one row without a payload. */
async function expectRefusedUntouched(
  setup: ReturnType<typeof audited>,
  probe: ReturnType<typeof probedPost>,
  status: number,
): Promise<void> {
  const response = await setup.handler(probe.request);
  expect(await setup.flush()).toBe(true);
  expect(response.status).toBe(status);
  expect(probe.pulled()).toBe(false);
  expect(probe.request.bodyUsed).toBe(false);
  expect(probe.request.clones).toBe(0);
  expect(setup.events).toHaveLength(1);
  expect(setup.events[0]?.statusCode).toBe(status);
  expect(setup.events[0]?.payload).toBeNull();
  expect('payloadTruncated' in (setup.events[0] ?? {})).toBe(false);
}

describe('a refused request is recorded without touching its body', () => {
  test('401 from hooks.authorize', async () => {
    const setup = audited({
      services: [service],
      hooks: { authorize: () => unauthorized() },
    });
    await expectRefusedUntouched(setup, probedPost(`/items/${ID}`), 401);
  });

  test("403 from a group's authorize", async () => {
    const setup = audited({
      groups: [
        {
          pathPrefix: 'v1',
          services: [service],
          hooks: { authorize: () => forbidden() },
        },
      ],
    });
    await expectRefusedUntouched(setup, probedPost(`/v1/items/${ID}`), 403);
  });

  test('an early response from hooks.onRequest, for an endpoint and for a raw route', async () => {
    const onRequest = () => new Response('slow down', { status: 429 });
    const endpoint = audited({ services: [service], hooks: { onRequest } });
    await expectRefusedUntouched(endpoint, probedPost(`/items/${ID}`), 429);

    const raw = audited({
      rawRoutes: [{ method: 'POST', path: '/hook', handler: () => new Response(null) }],
      hooks: { onRequest },
    });
    await expectRefusedUntouched(raw, probedPost('/hook'), 429);
  });

  test('404 for a path no route serves', async () => {
    const setup = audited({ services: [service] });
    await expectRefusedUntouched(setup, probedPost('/nowhere'), 404);
  });

  test('405 for a path served under another method', async () => {
    const setup = audited({ services: [service] });
    await expectRefusedUntouched(
      setup,
      probedPost(`/items/${ID}`, { 'content-type': 'application/json' }, 'PUT'),
      405,
    );
  });
});

describe('a non-JSON body is never read for the payload', () => {
  test('a multipart upload to an admitted endpoint is not cloned', async () => {
    const setup = audited({ services: [service], hooks: { authorize: () => undefined } });
    const form = new FormData();
    form.set('title', 'report');
    form.set('file', new File(['x'.repeat(4096)], 'report.bin'));
    const request = new CloneProbeRequest(`http://localhost/items/${ID}/upload`, {
      method: 'POST',
      body: form,
    });
    const response = await setup.handler(request);
    expect(await setup.flush()).toBe(true);
    expect(response.status).toBe(200);
    expect(request.clones).toBe(0);
    expect(setup.events[0]?.payload).toBeNull();
  });

  test('a multipart body to an admitted raw route is neither cloned nor pulled', async () => {
    const setup = audited({
      rawRoutes: [{ method: 'POST', path: '/assets', handler: () => new Response(null) }],
    });
    const probe = probedPost('/assets', {
      'content-type': 'multipart/form-data; boundary=b',
    });
    const response = await setup.handler(probe.request);
    expect(await setup.flush()).toBe(true);
    expect(response.status).toBe(200);
    expect(probe.pulled()).toBe(false);
    expect(probe.request.clones).toBe(0);
    expect(setup.events[0]?.payload).toBeNull();
  });

  test('text/plain is read only where the endpoint takes its JSON under it', async () => {
    const origin = 'https://app.example.com';
    const setup = audited({ services: [service], cors: { origin: [origin] } });
    const headers = { 'content-type': 'text/plain;charset=UTF-8', origin };
    const beacon = probedPost(`/items/${ID}/beacon`, headers);
    expect((await setup.handler(beacon.request)).status).toBe(200);
    const raw = audited({
      rawRoutes: [{ method: 'POST', path: '/note', handler: () => new Response(null) }],
    });
    const note = probedPost('/note', headers);
    expect((await raw.handler(note.request)).status).toBe(200);
    expect(await setup.flush()).toBe(true);
    expect(await raw.flush()).toBe(true);
    expect(beacon.request.clones).toBe(1);
    expect(setup.events[0]?.payload).toEqual({ name: 'secret', token: '[redacted]' });
    expect(note.request.clones).toBe(0);
    expect(note.pulled()).toBe(false);
    expect(raw.events[0]?.payload).toBeNull();
  });
});

describe('an admitted JSON request still records its payload', () => {
  test('after both authorize hooks, sanitised', async () => {
    const order: string[] = [];
    const setup = audited({
      groups: [
        {
          pathPrefix: 'v1',
          services: [service],
          hooks: { authorize: () => void order.push('group') },
        },
      ],
      hooks: { authorize: () => void order.push('global') },
    });
    const probe = probedPost(`/v1/items/${ID}`, {
      'content-type': 'application/json; charset=utf-8',
    });
    const response = await setup.handler(probe.request);
    expect(await setup.flush()).toBe(true);
    expect(response.status).toBe(200);
    expect(order).toEqual(['global', 'group']);
    expect(probe.request.clones).toBe(1);
    expect(setup.events[0]?.payload).toEqual({ name: 'secret', token: '[redacted]' });
    expect('payloadTruncated' in (setup.events[0] ?? {})).toBe(false);
  });

  test('a body past payloadMaxBytes is marked truncated', async () => {
    const setup = audited({ services: [service] }, { payloadMaxBytes: 8 });
    const probe = probedPost(`/items/${ID}`);
    const response = await setup.handler(probe.request);
    expect(await setup.flush()).toBe(true);
    expect(response.status).toBe(200);
    expect(probe.request.clones).toBe(1);
    expect(setup.events[0]?.payload).toBeNull();
    expect(setup.events[0]?.payloadTruncated).toBe(true);
  });

  test('a raw route admitted by onRequest records a +json body', async () => {
    const setup = audited({
      rawRoutes: [
        {
          method: 'POST',
          path: '/patch',
          handler: async (req) => new Response(await req.text()),
        },
      ],
      hooks: { onRequest: () => undefined },
    });
    const probe = probedPost('/patch', {
      'content-type': 'application/merge-patch+json',
    });
    const response = await setup.handler(probe.request);
    expect(await response.json()).toEqual({ name: 'secret', token: 't' });
    expect(await setup.flush()).toBe(true);
    expect(probe.request.clones).toBe(1);
    expect(setup.events[0]?.payload).toEqual({ name: 'secret', token: '[redacted]' });
  });
});
