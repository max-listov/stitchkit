import { expect, test } from 'bun:test';
import { z } from 'zod';
import { defineContract } from '../src/entrypoints/contract';
import {
  createJsonPostClients,
  createScopedClients,
  type JsonPostAdapter,
  type JsonPostClients,
} from '../src/entrypoints/http';

const read = { method: 'POST', path: '/read', desc: 'Read', output: z.string() } as const;
const account = defineContract(
  { prefix: 'account', scope: 'account' },
  {
    grants: { ...read, input: z.object({ limit: z.number().default(2) }) },
    empty: { ...read, path: '/empty', input: z.strictObject({}) },
    hidden: { ...read, path: '/hidden', expose: ['CLI'] },
  },
);
const posts = defineContract(
  { prefix: 'posts', scope: 'account' },
  {
    run: {
      ...read,
      input: z.object({ value: z.string().transform((value) => value.length) }),
    },
  },
);
const admin = defineContract(
  { prefix: 'admin', scope: 'admin' },
  {
    grants: { ...read, input: z.object({ id: z.number() }), output: z.number() },
    ping: { ...read, path: '/ping' },
  },
);
const registry = { account: [account, posts], admin } as const;
const scopes = { account: { pathPrefix: '/api' }, admin: {} };
const baseUrl = 'https://service.test';

test('a JSON POST adapter sees a correlated operation and only an admitted call sends', async () => {
  const seen: { url: string; body: unknown }[] = [];
  const sdk: JsonPostClients<typeof registry> = createJsonPostClients(
    registry,
    {
      baseUrl,
      async fetch(input, init) {
        const req = new Request(input, init);
        seen.push({ url: req.url, body: await req.json() });
        return Response.json(req.url.includes('admin') ? 3 : 'ok');
      },
    },
    scopes,
    async (op) => {
      if (op.namespace === 'account' && op.name === 'grants') {
        const input = op.endpoint.input.parse(op.input);
        if (input.limit > 10) throw new Error('local refusal');
        return op.call(input);
      }
      if (op.namespace === 'account' && op.name === 'run') {
        const value: number = op.endpoint.input.parse(op.input).value;
        expect(value).toBe(3);
        return op.call(op.input);
      }
      return op.call();
    },
  );
  expect(Object.keys(sdk.account).sort()).toEqual(['empty', 'grants', 'run']);
  await expect(sdk.account.grants({ limit: 11 })).rejects.toThrow('local refusal');
  expect(seen).toEqual([]);
  expect(await sdk.account.grants()).toBe('ok');
  expect(await sdk.account.run({ value: 'abc' })).toBe('ok');
  expect(await sdk.admin.grants({ id: 4 })).toBe(3);
  expect(seen).toEqual([
    { url: `${baseUrl}/api/account/read`, body: { limit: 2 } },
    { url: `${baseUrl}/api/posts/read`, body: { value: 'abc' } },
    { url: `${baseUrl}/admin/read`, body: { id: 4 } },
  ]);
});

test('one adapter prepares different schemas, forwards defaults and never sends a refusal', async () => {
  let parses = 0;
  const methods = defineContract(
    { prefix: 'catalog', scope: 'account' },
    {
      page: {
        ...read,
        path: '/page',
        input: z.strictObject({ limit: z.number().default(20) }).refine(async () => {
          parses++;
          return true;
        }),
      },
      item: {
        ...read,
        path: '/item',
        input: z.strictObject({ id: z.string().min(1) }),
        output: z.number(),
      },
      ping: { ...read, path: '/ping' },
    },
  );
  const contracts = { account: methods };
  const requests: unknown[] = [];
  const controller = new AbortController();
  const checked: JsonPostAdapter<typeof contracts> = async (op) => {
    const prepared = await op.prepare();
    if (!prepared.success) {
      expect(prepared.error).toBeInstanceOf(z.ZodError);
      expect(prepared).not.toHaveProperty('call');
      throw new Error('Rejected locally');
    }
    if (op.options.signal === controller.signal) controller.abort();
    return prepared.call();
  };
  const sdk = createJsonPostClients(
    contracts,
    {
      baseUrl,
      async fetch(input, init) {
        const request = new Request(input, init);
        requests.push(await request.json());
        return Response.json(request.url.endsWith('/item') ? 42 : 'ok');
      },
    },
    { account: {} },
    checked,
  );
  await expect(sdk.account.item({ id: '' })).rejects.toThrow('Rejected locally');
  await expect(
    sdk.account.item({ id: 'a' }, { signal: controller.signal }),
  ).rejects.toMatchObject({
    code: 'REQUEST_ABORTED',
  });
  await expect(
    sdk.account.ping({}, { signal: AbortSignal.abort() }),
  ).rejects.toMatchObject({
    code: 'REQUEST_ABORTED',
  });
  expect(requests).toEqual([]);
  expect(await sdk.account.page()).toBe('ok');
  expect(parses).toBe(1);
  expect(await sdk.account.item({ id: 'a' })).toBe(42);
  expect(requests).toEqual([{ limit: 20 }, { id: 'a' }]);
});

test('before dispatch and in flight, a projected signal reaches the correct withOptions overload', async () => {
  let calls = 0;
  const started = Promise.withResolvers<AbortSignal>();
  const sdk = createJsonPostClients(
    registry,
    {
      baseUrl,
      fetch(input, init) {
        calls++;
        const { signal } = new Request(input, init);
        started.resolve(signal);
        return new Promise<Response>((_, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
        );
      },
    },
    scopes,
    async (op) => {
      if (op.name === 'run') return op.call();
      const prepared = await op.prepare();
      if (!prepared.success) throw prepared.error;
      return prepared.call();
    },
  );
  const stop = { signal: AbortSignal.abort() };
  for (const call of [
    () => sdk.admin.ping({}, stop),
    () => sdk.account.empty({}, stop),
    () => sdk.account.grants({}, stop),
    () => sdk.account.run({ value: 'a' }, stop),
  ]) {
    await expect(call()).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });
  }
  const override = { signal: undefined, timeout: 123 };
  // @ts-expect-error a named variable must not smuggle a transport override either
  await expect(sdk.account.grants({}, override)).rejects.toThrow('only the signal');
  expect(calls).toBe(0);
  const controller = new AbortController();
  const result = sdk.account.grants({}, { signal: controller.signal });
  const signal = await started.promise;
  expect(signal.aborted).toBe(false);
  controller.abort();
  await expect(result).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });
  expect(signal.aborted).toBe(true);
  expect(calls).toBe(1);
});

test('a bare callback ignores the second argument and projection can redact the server failure', async () => {
  const marker = 'private-marker';
  let calls = 0;
  const config = {
    baseUrl,
    fetch: async () => {
      calls++;
      return calls === 1
        ? Response.json('ok')
        : Response.json(
            { error: { code: 'BAD_REQUEST', message: marker } },
            { status: 400 },
          );
    },
  };
  const client = createScopedClients(registry, config, scopes);
  const unrelated = {
    get signal() {
      throw new Error('callback argument read');
    },
  };
  expect(await Reflect.apply(client.account.grants, undefined, [{}, unrelated])).toBe(
    'ok',
  );
  const sdk = createJsonPostClients(registry, config, scopes, async (op) => {
    try {
      return await op.call();
    } catch {
      throw new Error('Application request failed');
    }
  });
  const result = await sdk.account.grants().catch((error: unknown) => error);
  expect(result).toEqual(new Error('Application request failed'));
  expect(String(result)).not.toContain(marker);
  expect(calls).toBe(2);
});

test('static JSON POST projections reject unsupported operations and configs before dispatch', () => {
  const meta = { prefix: 'single', scope: 'account' } as const;
  const config = { baseUrl };
  for (const contract of [
    { meta, endpoints: { structural: { ...read, path: '/:id' } } } as const,
    defineContract(meta, {
      raw: { ...read, rawBody: true, input: z.object({}), expose: ['HTTP'] },
    }),
    defineContract(meta, { get: { ...read, method: 'GET' } }),
    defineContract(meta, { path: { ...read, path: '/:id' } }),
    defineContract(meta, { tail: { ...read, path: '/*tail' } }),
    defineContract(meta, {
      params: { ...read, path: '/:id', params: z.object({ id: z.string() }) },
    }),
    defineContract(meta, {
      file: { ...read, multipart: { files: { file: {} } }, expose: ['HTTP'] },
    }),
    defineContract(meta, {
      bytes: {
        method: 'POST',
        path: '/',
        desc: 'Raw',
        rawResponse: true,
        expose: ['HTTP'],
      },
    }),
    defineContract(meta, {
      events: {
        method: 'POST',
        path: '/',
        desc: 'Stream',
        stream: { item: z.string() },
        expose: ['HTTP'],
      },
    }),
  ])
    expect(() =>
      createJsonPostClients({ test: contract }, config, scopes, async () => {
        throw new Error('unexpected dispatch');
      }),
    ).toThrow('static JSON POST');
  expect(() =>
    createJsonPostClients({ test: [account, account] }, config, scopes, (op) =>
      op.call(),
    ),
  ).toThrow('duplicate method');
  for (const scope of [
    { bound: { limit: 1 } },
    { stripPrefixKeys: ['id'] },
    { pathPrefix: '/:id' },
  ]) {
    expect(() =>
      Reflect.apply(createJsonPostClients, undefined, [
        { account },
        config,
        { account: scope },
        () => undefined,
      ]),
    ).toThrow('static prefix');
  }
  expect(() =>
    Reflect.apply(createJsonPostClients, undefined, [
      registry,
      config,
      { account: {} },
      () => undefined,
    ]),
  ).toThrow('Missing client config');
});
