import { describe, expect, test } from 'bun:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { z } from 'zod';
import { AppError, defineContract } from '../src/entrypoints/contract';
import { createServer, implement } from '../src/entrypoints/server';
import { defineRuntimeTool } from '../src/entrypoints/tools';
import {
  createMcpHandler,
  createMcpHttpRoute,
  type McpHttpHandler,
} from '../src/entrypoints/tools/mcp';
import { createToolkit } from '../src/entrypoints/tools/toolkit';
import { MCP_CATALOG_HEADER } from '../src/tools/mcp/catalog-stamp';

function makeServices(options?: { slowMs?: number }) {
  const health = implement(
    defineContract(
      { prefix: 'health' },
      {
        ping: {
          method: 'GET',
          path: '/ping',
          desc: 'Check service health status',
          expose: ['MCP'] as const,
          tool: { name: 'health_ping' },
          output: z.object({ ok: z.boolean() }),
        },
      },
    ),
    { ping: () => ({ ok: true }) },
  );
  const invoices = implement(
    defineContract(
      { prefix: 'invoices' },
      {
        list: {
          method: 'GET',
          path: '/',
          desc: 'List customer billing invoices',
          expose: ['MCP'] as const,
          tool: { name: 'invoices_list' },
          input: z.object({ customerId: z.string().min(1) }),
          output: z.object({ items: z.array(z.string()) }),
        },
        missing: {
          method: 'GET',
          path: '/missing',
          desc: 'Always fails with NOT_FOUND for error-mapping check',
          expose: ['MCP'] as const,
          tool: { name: 'invoices_missing' },
          output: z.object({ ok: z.boolean() }),
        },
      },
    ),
    {
      list: async ({ input }) => {
        if (options?.slowMs) await Bun.sleep(options.slowMs);
        return { items: [`inv:${input.customerId}`] };
      },
      missing: () => {
        throw new AppError('NOT_FOUND', { message: 'Invoice missing', status: 404 });
      },
    },
  );
  const inventory = implement(
    defineContract(
      { prefix: 'inventory' },
      {
        check: {
          method: 'GET',
          path: '/check',
          desc: 'Check warehouse inventory stock',
          expose: ['MCP'] as const,
          tool: { name: 'inventory_check' },
          output: z.object({ stock: z.number() }),
        },
      },
    ),
    { check: () => ({ stock: 12 }) },
  );
  return [health, invoices, inventory];
}

function bearerPrincipal(req: Request): { sub: string } | null {
  const header = req.headers.get('authorization');
  if (!header?.startsWith('Bearer ')) return null;
  const token = header.slice('Bearer '.length);
  return { sub: token === '__empty__' ? '' : token };
}

async function startHttpMcp(handler: McpHttpHandler) {
  const server = createServer({
    services: [],
    rawRoutes: [createMcpHttpRoute({ path: '/mcp', handler })],
    port: 0,
    hostname: '127.0.0.1',
  });
  return {
    url: `http://127.0.0.1:${server.port}/mcp`,
    stop: async () => {
      await handler.close();
      await server.shutdown({ gracePeriodMs: 0 });
    },
  };
}

function initPayload(id = 1) {
  return {
    jsonrpc: '2.0',
    id,
    method: 'initialize',
    params: {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'raw-test-client', version: '1.0.0' },
    },
  };
}

function mcpPostRequest(
  url: string,
  body: string,
  headers: Record<string, string> = {},
): Request {
  return new Request(url, {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      authorization: 'Bearer alice',
      ...headers,
    },
    body,
  });
}

async function connectHttpClient(
  url: string,
  token: string,
  options?: {
    onToolsChanged?: (tools: string[]) => void;
    reconnectionRetries?: number;
  },
) {
  let resolveGetStream: (() => void) | undefined;
  const getStreamReady = new Promise<void>((resolve) => {
    resolveGetStream = resolve;
  });

  const wrappedFetch = async (
    input: string | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const response = await fetch(input, init);
    const method = init?.method ?? 'GET';
    if (method.toUpperCase() === 'GET' && response.status === 200) {
      resolveGetStream?.();
    }
    return response;
  };

  const client = new Client(
    { name: `client-${token}`, version: '1.0.0' },
    {
      ...(options?.onToolsChanged && {
        listChanged: {
          tools: {
            onChanged: (error, tools) => {
              if (!error && tools) {
                options.onToolsChanged?.(tools.map((t) => t.name).sort());
              }
            },
          },
        },
      }),
    },
  );
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: {
      headers: { authorization: `Bearer ${token}` },
    },
    fetch: wrappedFetch,
    reconnectionOptions: {
      initialReconnectionDelay: 10,
      maxReconnectionDelay: 20,
      reconnectionDelayGrowFactor: 1,
      maxRetries: options?.reconnectionRetries ?? 0,
    },
  });
  await client.connect(transport);
  await Promise.race([
    getStreamReady,
    Bun.sleep(1_500).then(() => {
      throw new Error('Timed out waiting for standalone GET /mcp SSE stream');
    }),
  ]);
  return { client, transport };
}

describe('createMcpHandler opt-in bounded stateful HTTP sessions', () => {
  test('E2E HTTP MCP lazy discovery hides non-initial tools, delivers notifications/tools/list_changed over GET SSE, and calls revealed tools', async () => {
    const calledHooks: string[] = [];
    const handler = createMcpHandler({
      serverInfo: { name: 'http-lazy-server', version: '1.0.0' },
      services: makeServices(),
      access: { open: 'local-operator' },
      auth: bearerPrincipal,
      sessions: { principal: (auth) => auth.sub },
      discovery: { mode: 'lazy', initialTools: ['health_ping'] },
      hooks: {
        afterToolCall: ({ toolName }) => {
          calledHooks.push(toolName);
        },
      },
    });
    const host = await startHttpMcp(handler);

    let resolveChanged: ((tools: string[]) => void) | undefined;
    const toolsChanged = new Promise<string[]>((resolve) => {
      resolveChanged = resolve;
    });

    const { client, transport } = await connectHttpClient(host.url, 'alice', {
      onToolsChanged: (tools) => resolveChanged?.(tools),
    });

    try {
      // Negative control: before tool_search, hidden tools are NOT in tools/list.
      const initialNames = (await client.listTools()).tools.map((t) => t.name).sort();
      expect(initialNames).toEqual(['health_ping', 'tool_search']);
      expect(initialNames).not.toContain('invoices_list');
      expect(initialNames).not.toContain('inventory_check');

      // Negative control: calling a hidden tool before searching is rejected.
      await expect(
        client.callTool({
          name: 'invoices_list',
          arguments: { customerId: 'c-1' },
        }),
      ).rejects.toThrow(/disabled/i);

      // Search enables invoices_list and pushes notifications/tools/list_changed over GET SSE.
      const searchRes = await client.callTool({
        name: 'tool_search',
        arguments: { query: 'billing invoices' },
      });
      expect(searchRes.isError).not.toBe(true);
      expect(searchRes.structuredContent).toMatchObject({
        enabledTools: ['invoices_list'],
      });

      const refreshedByNotification = await Promise.race([
        toolsChanged,
        Bun.sleep(2_000).then(() => {
          throw new Error(
            'Timed out waiting for notifications/tools/list_changed over HTTP SSE',
          );
        }),
      ]);
      expect(refreshedByNotification).toEqual([
        'health_ping',
        'invoices_list',
        'tool_search',
      ]);

      // Revealed tool is now callable and passes validation + hooks.
      const listedNames = (await client.listTools()).tools.map((t) => t.name).sort();
      expect(listedNames).toEqual(['health_ping', 'invoices_list', 'tool_search']);

      const callRes = await client.callTool({
        name: 'invoices_list',
        arguments: { customerId: 'cust-42' },
      });
      expect(callRes.isError).not.toBe(true);
      expect(callRes.structuredContent).toEqual({ items: ['inv:cust-42'] });
      expect(calledHooks).toContain('tool_search');
      expect(calledHooks).toContain('invoices_list');

      // Under lazy discovery, no catalog stamp header is claimed (ADR 0293).
      const probe = await fetch(host.url, {
        method: 'POST',
        headers: {
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          authorization: 'Bearer alice',
          'mcp-session-id': transport.sessionId ?? '',
          'mcp-protocol-version': '2025-11-25',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 99,
          method: 'tools/list',
          params: {},
        }),
      });
      expect(probe.status).toBe(200);
      expect(probe.headers.get(MCP_CATALOG_HEADER)).toBeNull();
    } finally {
      await client.close();
      await host.stop();
    }
  });

  test('isolates lazy discovery state between concurrent HTTP sessions and attaches catalog header on stateful POST without discovery', async () => {
    const handler = createMcpHandler({
      serverInfo: { name: 'http-isolated', version: '1.0.0' },
      services: makeServices(),
      access: { open: 'local-operator' },
      auth: bearerPrincipal,
      sessions: { principal: (auth) => auth.sub },
      discovery: { mode: 'lazy', initialTools: ['health_ping'] },
    });
    const host = await startHttpMcp(handler);

    const a = await connectHttpClient(host.url, 'alice');
    const b = await connectHttpClient(host.url, 'bob');
    try {
      await a.client.callTool({
        name: 'tool_search',
        arguments: { query: 'billing invoices' },
      });

      expect((await a.client.listTools()).tools.map((t) => t.name).sort()).toEqual([
        'health_ping',
        'invoices_list',
        'tool_search',
      ]);
      // Session B remains isolated with only initialTools + tool_search.
      expect((await b.client.listTools()).tools.map((t) => t.name).sort()).toEqual([
        'health_ping',
        'tool_search',
      ]);
    } finally {
      await Promise.all([a.client.close(), b.client.close()]);
      await host.stop();
    }

    // Without discovery, stateful POST carries catalog header, while GET SSE is not wrapped.
    const stampedHandler = createMcpHandler({
      serverInfo: { name: 'http-stamped', version: '1.0.0' },
      services: makeServices(),
      access: { open: 'local-operator' },
      auth: bearerPrincipal,
      sessions: { principal: (auth) => auth.sub },
    });
    try {
      const initRes = await stampedHandler.fetch(
        mcpPostRequest('http://127.0.0.1/mcp', JSON.stringify(initPayload())),
      );
      expect(initRes.status).toBe(200);
      expect(initRes.headers.get(MCP_CATALOG_HEADER)).toBeTruthy();
      const sessionId = initRes.headers.get('mcp-session-id');
      expect(sessionId).toBeTruthy();
      await initRes.text();

      const listRes = await stampedHandler.fetch(
        mcpPostRequest(
          'http://127.0.0.1/mcp',
          JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
          {
            'mcp-session-id': sessionId ?? '',
            'mcp-protocol-version': '2025-11-25',
          },
        ),
      );
      expect(listRes.status).toBe(200);
      expect(listRes.headers.get(MCP_CATALOG_HEADER)).toBeTruthy();
      await listRes.text();

      const sseRes = await stampedHandler.fetch(
        new Request('http://127.0.0.1/mcp', {
          method: 'GET',
          headers: {
            accept: 'text/event-stream',
            authorization: 'Bearer alice',
            'mcp-session-id': sessionId ?? '',
          },
        }),
      );
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get(MCP_CATALOG_HEADER)).toBeNull();
      await sseRes.body?.cancel();
    } finally {
      await stampedHandler.close();
    }
  });

  test('enforces principal binding (uniform 404 across GET/POST/DELETE), fail-closed empty principal, auth 401, Host/Origin 403, and observeRejection', async () => {
    let authCalls = 0;
    const rejectedStatuses: number[] = [];
    const handler = createMcpHandler({
      serverInfo: { name: 'http-security', version: '1.0.0' },
      services: makeServices(),
      access: { open: 'local-operator' },
      auth: (req) => {
        authCalls += 1;
        return bearerPrincipal(req);
      },
      protectedResource: {
        resource: 'https://api.example.com/mcp',
        authorizationServers: ['https://auth.example.com'],
      },
      sessions: { principal: (auth) => auth.sub },
      discovery: { mode: 'lazy', initialTools: ['health_ping'] },
      onTransportRejected: ({ response }) => {
        rejectedStatuses.push(response.status);
      },
    });

    try {
      // Host and Origin rejected BEFORE auth runs.
      const badHost = await handler.fetch(
        new Request('http://evil.example/mcp', {
          method: 'POST',
          headers: {
            host: 'evil.example',
            accept: 'application/json, text/event-stream',
            'content-type': 'application/json',
          },
          body: JSON.stringify(initPayload()),
        }),
      );
      expect(badHost.status).toBe(403);
      const badOrigin = await handler.fetch(
        new Request('http://127.0.0.1/mcp', {
          method: 'POST',
          headers: {
            origin: 'https://evil.example',
            accept: 'application/json, text/event-stream',
            'content-type': 'application/json',
          },
          body: JSON.stringify(initPayload()),
        }),
      );
      expect(badOrigin.status).toBe(403);
      expect(authCalls).toBe(0);

      // Missing auth → 401 with WWW-Authenticate.
      const unauth = await handler.fetch(
        new Request('http://127.0.0.1/mcp', {
          method: 'POST',
          headers: {
            accept: 'application/json, text/event-stream',
            'content-type': 'application/json',
          },
          body: JSON.stringify(initPayload()),
        }),
      );
      expect(unauth.status).toBe(401);
      expect(unauth.headers.get('www-authenticate')).toContain('resource_metadata');

      // Empty principal fails closed with 403 (never matches secretsEqual('', '')).
      const emptyPrincipal = await handler.fetch(
        mcpPostRequest('http://127.0.0.1/mcp', JSON.stringify(initPayload()), {
          authorization: 'Bearer __empty__',
        }),
      );
      expect(emptyPrincipal.status).toBe(403);

      // Alice initializes a session.
      const aliceInit = await handler.fetch(
        mcpPostRequest('http://127.0.0.1/mcp', JSON.stringify(initPayload())),
      );
      expect(aliceInit.status).toBe(200);
      const aliceSessionId = aliceInit.headers.get('mcp-session-id');
      expect(aliceSessionId).toBeTruthy();

      // Bob presenting Alice's session ID gets uniform 404 across POST tools/list, POST initialize, GET, DELETE.
      const bobList = await handler.fetch(
        mcpPostRequest(
          'http://127.0.0.1/mcp',
          JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
          { authorization: 'Bearer bob', 'mcp-session-id': aliceSessionId ?? '' },
        ),
      );
      expect(bobList.status).toBe(404);

      const bobInitSpoof = await handler.fetch(
        mcpPostRequest('http://127.0.0.1/mcp', JSON.stringify(initPayload(3)), {
          authorization: 'Bearer bob',
          'mcp-session-id': aliceSessionId ?? '',
        }),
      );
      expect(bobInitSpoof.status).toBe(404);

      const bobGet = await handler.fetch(
        new Request('http://127.0.0.1/mcp', {
          method: 'GET',
          headers: {
            accept: 'text/event-stream',
            authorization: 'Bearer bob',
            'mcp-session-id': aliceSessionId ?? '',
          },
        }),
      );
      expect(bobGet.status).toBe(404);

      const bobDelete = await handler.fetch(
        new Request('http://127.0.0.1/mcp', {
          method: 'DELETE',
          headers: {
            authorization: 'Bearer bob',
            'mcp-session-id': aliceSessionId ?? '',
          },
        }),
      );
      expect(bobDelete.status).toBe(404);

      // Unknown session ID returns identical 404 body even on POST initialize.
      const unknownInit = await handler.fetch(
        mcpPostRequest('http://127.0.0.1/mcp', JSON.stringify(initPayload(4)), {
          authorization: 'Bearer alice',
          'mcp-session-id': 'nonexistent-session-id',
        }),
      );
      expect(unknownInit.status).toBe(404);
      expect(await bobList.text()).toBe(await unknownInit.text());
      await aliceInit.text();

      // Alice's session is still alive and unaffected by Bob's attempts.
      const aliceList = await handler.fetch(
        mcpPostRequest(
          'http://127.0.0.1/mcp',
          JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/list', params: {} }),
          {
            authorization: 'Bearer alice',
            'mcp-session-id': aliceSessionId ?? '',
            'mcp-protocol-version': '2025-11-25',
          },
        ),
      );
      expect(aliceList.status).toBe(200);
      await aliceList.text();
      expect(rejectedStatuses).toEqual([403, 403, 401, 403, 404, 404, 404, 404, 404]);
    } finally {
      await handler.close();
    }
  });

  test('validates wire headers/body before reserving slots, bounds maxSessions under concurrency, handles DELETE and close()', async () => {
    const handler = createMcpHandler({
      serverInfo: { name: 'http-wire-bounds', version: '1.0.0' },
      services: makeServices(),
      access: { open: 'local-operator' },
      auth: bearerPrincipal,
      sessions: { principal: (auth) => auth.sub, maxSessions: 1 },
    });

    try {
      // Missing Accept → 406.
      const badAccept = await handler.fetch(
        new Request('http://127.0.0.1/mcp', {
          method: 'POST',
          headers: {
            accept: 'application/json',
            'content-type': 'application/json',
            authorization: 'Bearer alice',
          },
          body: JSON.stringify(initPayload()),
        }),
      );
      expect(badAccept.status).toBe(406);

      // Wrong Content-Type → 415.
      const badContentType = await handler.fetch(
        new Request('http://127.0.0.1/mcp', {
          method: 'POST',
          headers: {
            accept: 'application/json, text/event-stream',
            'content-type': 'text/plain',
            authorization: 'Bearer alice',
          },
          body: JSON.stringify(initPayload()),
        }),
      );
      expect(badContentType.status).toBe(415);

      // Oversized body (> 4 MiB) → 413.
      const oversized = await handler.fetch(
        mcpPostRequest('http://127.0.0.1/mcp', 'x'.repeat(4 * 1024 * 1024 + 64)),
      );
      expect(oversized.status).toBe(413);

      // Invalid JSON → 400.
      const badJson = await handler.fetch(
        mcpPostRequest('http://127.0.0.1/mcp', '{not-json'),
      );
      expect(badJson.status).toBe(400);

      // Batch array, initialize notification (missing id), and non-initialize without session ID → 400 without occupying any slot.
      const batchInit = await handler.fetch(
        mcpPostRequest('http://127.0.0.1/mcp', JSON.stringify([initPayload()])),
      );
      expect(batchInit.status).toBe(400);

      const initNotification = await handler.fetch(
        mcpPostRequest(
          'http://127.0.0.1/mcp',
          JSON.stringify({
            jsonrpc: '2.0',
            method: 'initialize',
            params: initPayload().params,
          }),
        ),
      );
      expect(initNotification.status).toBe(400);

      const nonInit = await handler.fetch(
        mcpPostRequest(
          'http://127.0.0.1/mcp',
          JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
        ),
      );
      expect(nonInit.status).toBe(400);

      // GET / DELETE without session ID → 400; PUT → 405.
      const getNoSession = await handler.fetch(
        new Request('http://127.0.0.1/mcp', {
          method: 'GET',
          headers: { accept: 'text/event-stream', authorization: 'Bearer alice' },
        }),
      );
      expect(getNoSession.status).toBe(400);

      const delNoSession = await handler.fetch(
        new Request('http://127.0.0.1/mcp', {
          method: 'DELETE',
          headers: { authorization: 'Bearer alice' },
        }),
      );
      expect(delNoSession.status).toBe(400);

      const putUnsupported = await handler.fetch(
        new Request('http://127.0.0.1/mcp', {
          method: 'PUT',
          headers: { authorization: 'Bearer alice' },
        }),
      );
      expect(putUnsupported.status).toBe(405);

      // Concurrent initialize race with maxSessions: 1 → strictly one 200 and one 503.
      const [r1, r2] = await Promise.all([
        handler.fetch(
          mcpPostRequest('http://127.0.0.1/mcp', JSON.stringify(initPayload(1))),
        ),
        handler.fetch(
          mcpPostRequest('http://127.0.0.1/mcp', JSON.stringify(initPayload(2))),
        ),
      ]);
      expect([r1.status, r2.status].sort((a, b) => a - b)).toEqual([200, 503]);
      const winner = r1.status === 200 ? r1 : r2;
      const sessionId = winner.headers.get('mcp-session-id');
      expect(sessionId).toBeTruthy();
      await winner.text();

      // DELETE with unsupported MCP-Protocol-Version returns 400 and leaves the live session intact.
      const badDelete = await handler.fetch(
        new Request('http://127.0.0.1/mcp', {
          method: 'DELETE',
          headers: {
            authorization: 'Bearer alice',
            'mcp-session-id': sessionId ?? '',
            'mcp-protocol-version': '1999-01-01',
          },
        }),
      );
      expect(badDelete.status).toBe(400);
      const stillAlive = await handler.fetch(
        mcpPostRequest(
          'http://127.0.0.1/mcp',
          JSON.stringify({ jsonrpc: '2.0', id: 29, method: 'tools/list', params: {} }),
          {
            authorization: 'Bearer alice',
            'mcp-session-id': sessionId ?? '',
            'mcp-protocol-version': '2025-11-25',
          },
        ),
      );
      expect(stillAlive.status).toBe(200);
      await stillAlive.text();

      // DELETE frees the slot; subsequent request on deleted session returns 404.
      const delRes = await handler.fetch(
        new Request('http://127.0.0.1/mcp', {
          method: 'DELETE',
          headers: {
            authorization: 'Bearer alice',
            'mcp-session-id': sessionId ?? '',
          },
        }),
      );
      expect(delRes.status).toBeLessThan(300);

      const afterDelete = await handler.fetch(
        mcpPostRequest(
          'http://127.0.0.1/mcp',
          JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }),
          { authorization: 'Bearer alice', 'mcp-session-id': sessionId ?? '' },
        ),
      );
      expect(afterDelete.status).toBe(404);

      // Freed slot accepts a fresh initialize.
      const freshInit = await handler.fetch(
        mcpPostRequest('http://127.0.0.1/mcp', JSON.stringify(initPayload(4))),
      );
      expect(freshInit.status).toBe(200);
      await freshInit.text();
    } finally {
      await handler.close();
    }

    // Closed handler refuses new requests with 503.
    const afterClose = await handler.fetch(
      mcpPostRequest('http://127.0.0.1/mcp', JSON.stringify(initPayload(5))),
    );
    expect(afterClose.status).toBe(503);
  });

  test('evicts idle sessions after idleTtlMs even with an open GET SSE stream, but protects in-flight POST calls', async () => {
    const handler = createMcpHandler({
      serverInfo: { name: 'http-idle-ttl', version: '1.0.0' },
      services: makeServices({ slowMs: 120 }),
      access: { open: 'local-operator' },
      auth: bearerPrincipal,
      sessions: { principal: (auth) => auth.sub, idleTtlMs: 70 },
    });
    const host = await startHttpMcp(handler);

    const { client, transport } = await connectHttpClient(host.url, 'alice', {
      reconnectionRetries: 0,
    });
    try {
      const sessionId = transport.sessionId;
      expect(sessionId).toBeTruthy();

      // An in-flight POST lasting 120ms (> 70ms idleTtlMs) is NOT evicted mid-flight.
      const slowCall = await client.callTool({
        name: 'invoices_list',
        arguments: { customerId: 'slow' },
      });
      expect(slowCall.isError).not.toBe(true);
      expect(slowCall.structuredContent).toEqual({ items: ['inv:slow'] });

      // Now stay idle past idleTtlMs: the open GET SSE stream does NOT pin the session.
      await Bun.sleep(150);

      const expiredRes = await fetch(host.url, {
        method: 'POST',
        headers: {
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          authorization: 'Bearer alice',
          'mcp-session-id': sessionId ?? '',
          'mcp-protocol-version': '2025-11-25',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 77,
          method: 'tools/list',
          params: {},
        }),
      });
      expect(expiredRes.status).toBe(404);
    } finally {
      await client.close();
      await host.stop();
    }
  });

  test('construction-time fail-closed validation and createToolkit stateful MCP handler with mapped errors', async () => {
    const services = makeServices();

    // sessions + legacy: 'reject' refused at compile time and runtime.
    expect(() =>
      // @ts-expect-error — stateful sessions cannot be combined with legacy: 'reject'
      createMcpHandler({
        serverInfo: { name: 'bad-legacy', version: '1' },
        services,
        access: { open: 'local-operator' },
        auth: bearerPrincipal,
        sessions: { principal: (auth: { sub: string }) => auth.sub },
        legacy: 'reject',
      }),
    ).toThrow(TypeError);

    // Invalid maxSessions and idleTtlMs rejected synchronously.
    expect(() =>
      createMcpHandler({
        serverInfo: { name: 'bad-max', version: '1' },
        services,
        access: { open: 'local-operator' },
        auth: bearerPrincipal,
        sessions: { principal: (auth) => auth.sub, maxSessions: 0 },
      }),
    ).toThrow(TypeError);

    expect(() =>
      createMcpHandler({
        serverInfo: { name: 'bad-ttl', version: '1' },
        services,
        access: { open: 'local-operator' },
        auth: bearerPrincipal,
        sessions: { principal: (auth) => auth.sub, idleTtlMs: 0 },
      }),
    ).toThrow(RangeError);

    // Unknown initialTools on static services rejected at construction time.
    expect(() =>
      createMcpHandler({
        serverInfo: { name: 'bad-static-discovery', version: '1' },
        services,
        access: { open: 'local-operator' },
        auth: bearerPrincipal,
        sessions: { principal: (auth) => auth.sub },
        discovery: { mode: 'lazy', initialTools: ['does_not_exist'] },
      }),
    ).toThrow(/unknown contract tool/i);

    // Colliding searchToolName on finite surfaces rejected at construction time.
    expect(() =>
      createMcpHandler({
        serverInfo: { name: 'bad-surface-discovery', version: '1' },
        surfaces: {
          default: {
            services,
            runtimeTools: [
              defineRuntimeTool({
                name: 'tool_search',
                description: 'Conflicting runtime tool',
                identity: { serviceName: 'rt', action: 'search', method: 'POST' },
                input: z.object({}),
                handler: () => undefined,
              }),
            ],
          },
        },
        selectSurface: () => 'default',
        access: { open: 'local-operator' },
        auth: bearerPrincipal,
        sessions: { principal: (auth) => auth.sub },
        discovery: { mode: 'lazy', initialTools: ['health_ping'] },
      }),
    ).toThrow(/collides/i);

    // Invalid discovery shape on dynamic services and empty surfaces rejected at construction time.
    expect(() =>
      createMcpHandler({
        serverInfo: { name: 'bad-dynamic-discovery', version: '1' },
        services: () => services,
        access: { open: 'local-operator' },
        auth: bearerPrincipal,
        sessions: { principal: (auth) => auth.sub },
        discovery: { mode: 'lazy', initialTools: ['health_ping'], maxResults: 0 },
      }),
    ).toThrow(TypeError);

    expect(() =>
      createMcpHandler({
        serverInfo: { name: 'bad-empty-surfaces', version: '1' },
        surfaces: {},
        selectSurface: (): never => {
          throw new Error('unreachable');
        },
        access: { open: 'local-operator' },
        auth: bearerPrincipal,
        sessions: { principal: (auth) => auth.sub },
        discovery: { mode: 'lazy', initialTools: ['health_ping'], maxResults: 0 },
      }),
    ).toThrow(TypeError);

    // createToolkit({ errors }).createMcpHandler supports stateful sessions + discovery end-to-end.
    const toolkit = createToolkit<{ readonly actor: string }>({
      errors: { codeMap: { NOT_FOUND: 'invoice_missing' } },
    });
    const toolkitHandler = toolkit.createMcpHandler({
      serverInfo: { name: 'toolkit-stateful-mcp', version: '1.0.0' },
      services,
      access: { open: 'local-operator' },
      auth: bearerPrincipal,
      context: (auth) => ({ actor: auth.sub }),
      sessions: { principal: (auth) => auth.sub },
      discovery: { mode: 'lazy', initialTools: ['invoices_missing'] },
    });
    const host = await startHttpMcp(toolkitHandler);
    const { client } = await connectHttpClient(host.url, 'alice');
    try {
      expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual([
        'invoices_missing',
        'tool_search',
      ]);
      const errRes = await client.callTool({ name: 'invoices_missing', arguments: {} });
      expect(errRes.isError).toBe(true);
      const text =
        Array.isArray(errRes.content) &&
        errRes.content[0] &&
        'text' in errRes.content[0] &&
        typeof errRes.content[0].text === 'string'
          ? errRes.content[0].text
          : '';
      expect(text).toContain('invoice_missing');
    } finally {
      await client.close();
      await host.stop();
    }
  });
});
