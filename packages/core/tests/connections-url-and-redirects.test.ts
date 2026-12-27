import { afterEach, describe, expect, test } from 'bun:test';
import {
  type AgentMountConfig,
  type AgentToolSet,
  mountAgentTools,
} from '../src/entrypoints/tools';
import {
  ConnectionRequestError,
  ConnectionUrlError,
  defineMcpClientConnection,
  defineOpenApiConnection,
  mountConnections,
} from '../src/entrypoints/tools/connections';
import { sanitizeHttpUrl } from '../src/internal/http-url';
import { AgentToolError } from '../src/tools/agent-tool-error';
import { fetchConnection } from '../src/tools/connections/http';
import { McpHttpClient } from '../src/tools/connections/mcp-client';
import { SseSession } from '../src/tools/connections/sse-session';
import { assertAllowedHost, assertConnectionUrl } from '../src/tools/connections/ssrf';
import { toolResultFromError } from '../src/tools/execute-result';
import type { RuntimeToolDefinition } from '../src/tools/runtime-tool';

const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

function startServer(fetch: (request: Request) => Response | Promise<Response>) {
  const s = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch });
  servers.push(s);
  return s.url;
}

async function callFirstTool(
  definitions: readonly RuntimeToolDefinition[],
  config: Omit<AgentMountConfig, 'access'> & { access?: AgentMountConfig['access'] } = {},
) {
  const tools: AgentToolSet = mountAgentTools([], {
    ...config,
    access: config.access ?? { open: 'local-operator' },
    runtimeTools: definitions,
  });
  const name = Object.keys(tools)[0];
  if (!name) throw new Error('No tool mounted');
  const execute = tools[name]?.execute;
  if (!execute) throw new Error('No execute');
  return execute({}, { toolCallId: 'test', messages: [] });
}

const SIMPLE_SPEC = {
  openapi: '3.1.0',
  paths: { '/items': { get: { operationId: 'listItems' } } },
};

describe('tools/connections 304 Not Modified vs HTTP redirect handling', () => {
  test('fetchConnection returns 304 Not Modified cleanly (with or without Location) and refuses 301/302/303/307/308 and 3xx with Location', async () => {
    let targetHits = 0;
    const target = startServer(() => {
      targetHits += 1;
      return Response.json({ reached: true });
    });

    // 1. 304 Not Modified (both plain and with a stray Location header) MUST NOT throw ConnectionUrlError.
    const notModifiedServer = startServer((req) => {
      const path = new URL(req.url).pathname;
      if (path === '/304-plain') {
        return new Response(null, { status: 304, headers: { etag: '"v1"' } });
      }
      if (path === '/304-with-location') {
        return new Response(null, {
          status: 304,
          headers: { etag: '"v1"', location: target.href },
        });
      }
      if (path === '/300-no-location') {
        return new Response('choices', { status: 300 });
      }
      if (path === '/300-with-location') {
        return new Response(null, { status: 300, headers: { location: target.href } });
      }
      if (path === '/305-with-location') {
        return new Response(null, { status: 305, headers: { location: target.href } });
      }
      const status = Number(path.slice(1));
      const withLocation = new URL(req.url).searchParams.get('loc') !== '0';
      return new Response('redirect body', {
        status,
        headers: withLocation ? { location: target.href } : undefined,
      });
    });

    const allowed = new Set([notModifiedServer.host]);

    const res304Plain = await fetchConnection(
      new URL('/304-plain', notModifiedServer),
      { method: 'GET' },
      allowed,
      'cache',
    );
    expect(res304Plain.status).toBe(304);
    expect(res304Plain.headers.get('etag')).toBe('"v1"');

    const res304Loc = await fetchConnection(
      new URL('/304-with-location', notModifiedServer),
      { method: 'GET' },
      allowed,
      'cache',
    );
    expect(res304Loc.status).toBe(304);

    // 300 without Location is not treated as a redirect either.
    const res300Plain = await fetchConnection(
      new URL('/300-no-location', notModifiedServer),
      { method: 'GET' },
      allowed,
      'cache',
    );
    expect(res300Plain.status).toBe(300);

    // Every real redirect status (with AND without Location) + 300/305 with Location is refused with ConnectionUrlError.
    for (const path of [
      '/301',
      '/301?loc=0',
      '/302',
      '/302?loc=0',
      '/303',
      '/307',
      '/308',
      '/300-with-location',
      '/305-with-location',
    ]) {
      const err = await fetchConnection(
        new URL(path, notModifiedServer),
        { method: 'GET' },
        allowed,
        'cache',
      ).catch((error: unknown) => error);
      expect(err).toBeInstanceOf(ConnectionUrlError);
      if (err instanceof ConnectionUrlError) {
        expect(err.message).toContain('refused a redirect');
        expect(err.url).not.toContain('?');
      }
    }
    expect(targetHits).toBe(0);
  });

  test('fetchConnection still throws ConnectionUrlError if redirect body.cancel() rejects and refuses opaqueredirect', async () => {
    const originalFetch = globalThis.fetch;
    let cancelCalls = 0;
    try {
      const stubFetch: typeof fetch = Object.assign(
        async (input: string | URL | Request) => {
          const href =
            typeof input === 'string'
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          if (href.endsWith('/opaque')) {
            // Synthetic opaqueredirect with status 200 proves the `response.type === 'opaqueredirect'` branch itself.
            const opaque = new Response(null, { status: 200 });
            Object.defineProperty(opaque, 'type', { value: 'opaqueredirect' });
            return opaque;
          }
          const body = new ReadableStream<Uint8Array>({
            cancel() {
              cancelCalls += 1;
              return Promise.reject(new Error('stream cancel boom'));
            },
          });
          return new Response(body, {
            status: 302,
            headers: { location: 'https://evil.example.com/next' },
          });
        },
        { preconnect: originalFetch.preconnect },
      );
      globalThis.fetch = stubFetch;

      const cancelErr = await fetchConnection(
        'https://allowed.example.com/redir?api_key=secret_token',
        { method: 'GET' },
        new Set(['allowed.example.com']),
        'cancel-test',
      ).catch((error: unknown) => error);
      expect(cancelCalls).toBe(1);
      expect(cancelErr).toBeInstanceOf(ConnectionUrlError);
      if (cancelErr instanceof ConnectionUrlError) {
        expect(cancelErr.message).toContain('refused a redirect');
        expect(cancelErr.url).toBe('https://allowed.example.com/redir');
        expect(cancelErr.url).not.toContain('secret_token');
      }

      const opaqueErr = await fetchConnection(
        'https://allowed.example.com/opaque',
        { method: 'GET' },
        new Set(['allowed.example.com']),
        'opaque-test',
      ).catch((error: unknown) => error);
      expect(opaqueErr).toBeInstanceOf(ConnectionUrlError);
      if (opaqueErr instanceof ConnectionUrlError) {
        expect(opaqueErr.message).toContain('refused a redirect');
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('304 Not Modified propagates as ConnectionRequestError (status 304) across OpenAPI, MCP Streamable HTTP, and SSE instead of a false redirect refusal', async () => {
    let sseFallbackHits = 0;
    const server304 = startServer((req) => {
      if (
        req.method === 'GET' &&
        req.headers.get('accept')?.includes('text/event-stream')
      ) {
        sseFallbackHits += 1;
      }
      return new Response(null, { status: 304, headers: { etag: '"unchanged"' } });
    });

    // 1. OpenAPI remote spec load hitting 304 throws ConnectionRequestError(304), not ConnectionUrlError.
    const specErr = await mountConnections([
      defineOpenApiConnection({ name: 'spec304', spec: `${server304.href}openapi.json` }),
    ]).catch((error: unknown) => error);
    expect(specErr).toBeInstanceOf(ConnectionRequestError);
    if (specErr instanceof ConnectionRequestError) {
      expect(specErr.status).toBe(304);
      expect(specErr.body).toBe('');
    }

    // 2. OpenAPI operation call hitting 304 throws AgentToolError caused by ConnectionRequestError(304).
    const { tools: defs } = await mountConnections([
      defineOpenApiConnection({
        name: 'api304',
        baseUrl: server304.href,
        spec: SIMPLE_SPEC,
      }),
    ]);
    const callErr = await callFirstTool(defs).catch((error: unknown) => error);
    expect(callErr).toBeInstanceOf(AgentToolError);
    if (callErr instanceof AgentToolError) {
      expect(callErr.cause).toBeInstanceOf(ConnectionRequestError);
      if (callErr.cause instanceof ConnectionRequestError) {
        expect(callErr.cause.status).toBe(304);
        expect(callErr.cause.body).toBe('');
      }
      expect(callErr.output).toMatchObject({
        error: 'CONNECTION_REQUEST_FAILED',
        retryable: false,
        details: { upstreamStatus: 304 },
      });
    }

    // 3. MCP Streamable HTTP hitting 304 throws ConnectionRequestError(304) without triggering SSE fallback.
    const client = new McpHttpClient('mcp304', 'inst-1', {
      transport: { url: server304.href },
      allowedHosts: new Set([server304.host]),
      timeoutMs: 1_000,
      maxResponseBytes: 1024,
    });
    try {
      const mcpErr = await client
        .request('initialize', {}, undefined)
        .catch((e: unknown) => e);
      expect(mcpErr).toBeInstanceOf(ConnectionRequestError);
      if (mcpErr instanceof ConnectionRequestError) {
        expect(mcpErr.status).toBe(304);
        expect(mcpErr.body).toBe('');
      }
      expect(sseFallbackHits).toBe(0);
      const projected = toolResultFromError(mcpErr);
      expect(projected).toMatchObject({
        ok: false,
        code: 'CONNECTION_REQUEST_FAILED',
        retryable: false,
      });
    } finally {
      client.teardown();
    }

    // 4. Legacy SSE session open hitting 304 fails with ConnectionRequestError(304).
    const session = new SseSession('sse304', 'inst-2', {
      baseUrl: server304.href,
      allowedHosts: new Set([server304.host]),
      headers: {},
      timeoutMs: 1_000,
      maxResponseBytes: 1024,
    });
    try {
      const sseErr = await session.ready().catch((e: unknown) => e);
      expect(sseErr).toBeInstanceOf(ConnectionRequestError);
      if (sseErr instanceof ConnectionRequestError) {
        expect(sseErr.status).toBe(304);
      }
    } finally {
      session.close();
    }
  });
});

describe('tools/connections embedded credentials refusal and URL sanitization', () => {
  const SECRET_USER = 'alice_secret_user';
  const SECRET_PASS = 's3cr3t_p4ss_9876';
  const SECRET_TOKEN = 'query_api_key_token_54321';
  const USER_PASS = `${SECRET_USER}:${SECRET_PASS}`;
  const withUserinfo = (scheme: string, userinfo: string, hostAndPath: string) =>
    `${scheme}://${userinfo}@${hostAndPath}`;

  test('sanitizeHttpUrl is strictly idempotent across http(s), special schemes, non-hierarchical schemes, uppercase schemes, URL instances, and invalid strings', () => {
    const cases: Array<readonly [string | URL, string]> = [
      [
        withUserinfo(
          'https',
          USER_PASS,
          `api.example.com:8443/v1/items?token=${SECRET_TOKEN}#frag`,
        ),
        'https://api.example.com:8443/v1/items',
      ],
      [
        withUserinfo('HTTPS', USER_PASS, `API.EXAMPLE.COM/v1?token=${SECRET_TOKEN}`),
        'https://api.example.com/v1',
      ],
      [
        new URL(
          withUserinfo(
            'https',
            USER_PASS,
            `api.example.com/direct?token=${SECRET_TOKEN}`,
          ),
        ),
        'https://api.example.com/direct',
      ],
      ['http://[::1]:8080/path?x=1', 'http://[::1]:8080/path'],
      [withUserinfo('ftp', USER_PASS, 'files.example.com/secret.txt'), 'ftp:[redacted]'],
      [withUserinfo('FTP', USER_PASS, 'files.example.com/secret.txt'), 'ftp:[redacted]'],
      ['FTP:[redacted]', 'ftp:[redacted]'],
      [withUserinfo('ws', USER_PASS, 'socket.example.com/feed'), 'ws:[redacted]'],
      [withUserinfo('wss', USER_PASS, 'socket.example.com/feed'), 'wss:[redacted]'],
      ['file:///etc/passwd', 'file:[redacted]'],
      [`data:text/plain;base64,${SECRET_PASS}`, 'data:[redacted]'],
      ['javascript:alert(1)', 'javascript:[redacted]'],
      ['http:[redacted]', '[invalid-url]'],
      ['https:[redacted]', '[invalid-url]'],
      [withUserinfo('https', USER_PASS, 'bad host:99999/path'), '[invalid-url]'],
      ['[invalid-url]', '[invalid-url]'],
    ];

    for (const [raw, expected] of cases) {
      const once = sanitizeHttpUrl(raw);
      expect(once).toBe(expected);
      // Double sanitization (as happens when ssrf.ts passes sanitized URL into ConnectionUrlError) MUST stay identical.
      expect(sanitizeHttpUrl(once)).toBe(expected);
      expect(once).not.toContain(SECRET_USER);
      expect(once).not.toContain(SECRET_PASS);
      expect(once).not.toContain(SECRET_TOKEN);
    }

    // Direct ConnectionUrlError construction also sanitizes error.url.
    const direct = new ConnectionUrlError(
      'direct refusal',
      withUserinfo('https', USER_PASS, `example.com/a?api_key=${SECRET_TOKEN}`),
    );
    expect(direct.url).toBe('https://example.com/a');
    expect(direct.url).not.toContain(SECRET_USER);
    expect(direct.url).not.toContain(SECRET_PASS);
    expect(direct.url).not.toContain(SECRET_TOKEN);
  });

  test('assertConnectionUrl rejects embedded credentials, empty authority @ delimiters, bad schemes, and unparseable URLs without leaking raw secrets while allowing legitimate @ in path/query/hash', () => {
    const refusedUrls: Array<readonly [string, string, string]> = [
      [
        withUserinfo('https', USER_PASS, `api.example.com/v1?token=${SECRET_TOKEN}`),
        'embedded credentials',
        'https://api.example.com/v1',
      ],
      [
        withUserinfo('https', SECRET_USER, 'api.example.com/v1'),
        'embedded credentials',
        'https://api.example.com/v1',
      ],
      [
        withUserinfo('https', `:${SECRET_PASS}`, 'api.example.com/v1'),
        'embedded credentials',
        'https://api.example.com/v1',
      ],
      [
        withUserinfo('https', '%75ser:%70ass', 'api.example.com/v1'),
        'embedded credentials',
        'https://api.example.com/v1',
      ],
      [
        'https://:@api.example.com/v1',
        'embedded credentials',
        'https://api.example.com/v1',
      ],
      [
        'https://@api.example.com/v1',
        'embedded credentials',
        'https://api.example.com/v1',
      ],
      [
        'https:/@api.example.com/v1',
        'embedded credentials',
        'https://api.example.com/v1',
      ],
      ['https:@api.example.com/v1', 'embedded credentials', 'https://api.example.com/v1'],
      [
        'ht\ttps://:@api.example.com/v1',
        'embedded credentials',
        'https://api.example.com/v1',
      ],
      [
        'https://\t:@api.example.com/v1',
        'embedded credentials',
        'https://api.example.com/v1',
      ],
      [
        '\x00https://:@api.example.com/v1\x00',
        'embedded credentials',
        'https://api.example.com/v1',
      ],
      [
        withUserinfo('ftp', USER_PASS, 'api.example.com/v1'),
        'must use http(s)',
        'ftp:[redacted]',
      ],
      [
        withUserinfo('ws', USER_PASS, 'api.example.com/v1'),
        'must use http(s)',
        'ws:[redacted]',
      ],
      [`data:text/plain,${SECRET_PASS}`, 'must use http(s)', 'data:[redacted]'],
      [
        withUserinfo('https', USER_PASS, `bad host:99999/v1?token=${SECRET_TOKEN}`),
        'unparseable URL',
        '[invalid-url]',
      ],
    ];

    for (const [raw, expectedReason, expectedUrl] of refusedUrls) {
      let caught: unknown;
      try {
        assertConnectionUrl(raw, 'conn');
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ConnectionUrlError);
      if (caught instanceof ConnectionUrlError) {
        expect(caught.message).toContain(expectedReason);
        expect(caught.url).toBe(expectedUrl);
        expect(caught.message).not.toContain(SECRET_USER);
        expect(caught.message).not.toContain(SECRET_PASS);
        expect(caught.message).not.toContain(SECRET_TOKEN);
        expect(caught.url).not.toContain(SECRET_USER);
        expect(caught.url).not.toContain(SECRET_PASS);
        expect(caught.url).not.toContain(SECRET_TOKEN);
        expect(caught.cause).toBeUndefined();
      }
    }

    // Relative, same-scheme authority, cross-scheme authority, and control-char authority delimiters against baseUrl are refused with exact reason and sanitized URL.
    const refusedWithBase: Array<readonly [string, string, string]> = [
      [
        `//${USER_PASS}@good.example.com/post`,
        'https://good.example.com/events',
        'https://good.example.com/post',
      ],
      [
        '//:@good.example.com/post',
        'https://good.example.com/events',
        'https://good.example.com/post',
      ],
      [
        '/\\:@good.example.com/post',
        'https://good.example.com/events',
        'https://good.example.com/post',
      ],
      [
        '///@good.example.com/post',
        'https://good.example.com/events',
        'https://good.example.com/post',
      ],
      [
        '/\t/@good.example.com/post',
        'https://good.example.com/events',
        'https://good.example.com/post',
      ],
      [
        'https://:@good.example.com/post',
        'https://good.example.com/events',
        'https://good.example.com/post',
      ],
      [
        'https:/\\:@good.example.com/post',
        'https://good.example.com/events',
        'https://good.example.com/post',
      ],
      [
        'https:\\/:@good.example.com/post',
        'https://good.example.com/events',
        'https://good.example.com/post',
      ],
      [
        'https:\\\\:@good.example.com/post',
        'https://good.example.com/events',
        'https://good.example.com/post',
      ],
      [
        'https:/\n/@good.example.com/post',
        'https://good.example.com/events',
        'https://good.example.com/post',
      ],
      [
        'https:/@good.example.com/post',
        'http://good.example.com/events',
        'https://good.example.com/post',
      ],
      [
        'https:@good.example.com/post',
        'http://good.example.com/events',
        'https://good.example.com/post',
      ],
      [
        '/messages',
        'https://:@good.example.com/events',
        'https://good.example.com/messages',
      ],
    ];
    for (const [rel, base, expectedUrl] of refusedWithBase) {
      let caught: unknown;
      try {
        assertConnectionUrl(rel, 'sse', base);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ConnectionUrlError);
      if (caught instanceof ConnectionUrlError) {
        expect(caught.message).toContain('embedded credentials');
        expect(caught.url).toBe(expectedUrl);
        expect(caught.message).not.toContain(SECRET_USER);
        expect(caught.message).not.toContain(SECRET_PASS);
        expect(caught.url).not.toContain(SECRET_USER);
        expect(caught.url).not.toContain(SECRET_PASS);
      }
    }

    // Negative controls: legitimate `@` in pathname, query, hash, or same-scheme relative paths MUST succeed.
    expect(assertConnectionUrl('https://example.com/@user', 'ok').pathname).toBe(
      '/@user',
    );
    expect(assertConnectionUrl('https://example.com/path?email=a@b', 'ok').search).toBe(
      '?email=a@b',
    );
    expect(assertConnectionUrl('https://example.com/#a@b', 'ok').hash).toBe('#a@b');
    expect(assertConnectionUrl('https://example.com\\@evil.com', 'ok').pathname).toBe(
      '/@evil.com',
    );
    expect(
      assertConnectionUrl('/@user/messages', 'ok', 'https://good.example.com/dir/sse')
        .href,
    ).toBe('https://good.example.com/@user/messages');
    expect(
      assertConnectionUrl('@user/messages', 'ok', 'https://good.example.com/dir/sse')
        .href,
    ).toBe('https://good.example.com/dir/@user/messages');
    expect(
      assertConnectionUrl(
        'https:/@user/messages',
        'ok',
        'https://good.example.com/dir/sse',
      ).href,
    ).toBe('https://good.example.com/@user/messages');
    expect(
      assertConnectionUrl(
        'https:/\n@user/messages',
        'ok',
        'https://good.example.com/dir/sse',
      ).href,
    ).toBe('https://good.example.com/@user/messages');
    expect(
      assertConnectionUrl(
        'https:@user/messages',
        'ok',
        'https://good.example.com/dir/sse',
      ).href,
    ).toBe('https://good.example.com/dir/@user/messages');
    expect(
      assertConnectionUrl(
        'https:\\@user/messages',
        'ok',
        'https://good.example.com/dir/sse',
      ).href,
    ).toBe('https://good.example.com/@user/messages');

    // assertAllowedHost also sanitizes credentials & query parameters in ConnectionUrlError.url.
    let hostErr: unknown;
    try {
      assertAllowedHost(
        new URL(
          withUserinfo('https', USER_PASS, `evil.example.com/x?api_key=${SECRET_TOKEN}`),
        ),
        new Set(['allowed.example.com']),
        'fence',
      );
    } catch (error) {
      hostErr = error;
    }
    expect(hostErr).toBeInstanceOf(ConnectionUrlError);
    if (hostErr instanceof ConnectionUrlError) {
      expect(hostErr.url).toBe('https://evil.example.com/x');
      expect(hostErr.message).not.toContain(SECRET_USER);
      expect(hostErr.message).not.toContain(SECRET_PASS);
      expect(hostErr.message).not.toContain(SECRET_TOKEN);
    }
  });

  test('define*, mountConnections, OpenAPI operation servers, query auth redirects, and SSE endpoint frames refuse credentials and never leak secrets', async () => {
    let networkHits = 0;
    const live = startServer((req) => {
      networkHits += 1;
      const path = new URL(req.url).pathname;
      if (path === '/redirect-query') {
        return new Response(null, {
          status: 302,
          headers: { location: `http://127.0.0.1:${live.port}/dest` },
        });
      }
      if (path === '/non-object-spec') {
        return Response.json(['not', 'an', 'object']);
      }
      if (path === '/sse-cred-endpoint') {
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  `event: endpoint\ndata: ${withUserinfo('http', USER_PASS, `${live.host}/post`)}\n\n`,
                ),
              );
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        );
      }
      if (path === '/sse-bad-endpoint') {
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  `event: endpoint\ndata: ${withUserinfo('http', USER_PASS, '[bad/post')}\n\n`,
                ),
              );
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        );
      }
      return Response.json({ ok: true });
    });

    // 1. defineMcpClientConnection & defineOpenApiConnection refuse credentials eagerly with zero network I/O.
    const credUrl = withUserinfo('http', USER_PASS, `${live.host}/api`);
    expect(() =>
      defineMcpClientConnection({ name: 'mcp-cred', transport: { url: credUrl } }),
    ).toThrow(ConnectionUrlError);
    expect(() =>
      defineOpenApiConnection({
        name: 'oa-base-cred',
        baseUrl: credUrl,
        spec: SIMPLE_SPEC,
      }),
    ).toThrow(ConnectionUrlError);
    expect(() =>
      defineOpenApiConnection({
        name: 'oa-spec-cred',
        spec: withUserinfo('http', USER_PASS, `${live.host}/openapi.json`),
      }),
    ).toThrow(ConnectionUrlError);
    // Negative control: inline JSON spec with leading whitespace is accepted without URL validation.
    expect(
      defineOpenApiConnection({
        name: 'oa-inline-json',
        baseUrl: live.href,
        spec: '  \n { "openapi": "3.1.0", "paths": {} }',
      }).kind,
    ).toBe('openapi');
    expect(networkHits).toBe(0);

    // 2. Direct fetchConnection and McpHttpClient refuse credentials before network I/O.
    const fetchErr = await fetchConnection(
      credUrl,
      { method: 'GET' },
      new Set([live.host]),
      'direct',
    ).catch((e: unknown) => e);
    expect(fetchErr).toBeInstanceOf(ConnectionUrlError);
    if (fetchErr instanceof ConnectionUrlError) {
      expect(fetchErr.url).toBe(`http://${live.host}/api`);
      expect(fetchErr.message).not.toContain(SECRET_PASS);
    }
    const directMcp = new McpHttpClient('mcp-direct-cred', 'inst-cred', {
      transport: { url: credUrl },
      allowedHosts: new Set([live.host]),
      timeoutMs: 1_000,
      maxResponseBytes: 1024,
    });
    try {
      const directMcpErr = await directMcp
        .request('initialize', {}, undefined)
        .catch((e: unknown) => e);
      expect(directMcpErr).toBeInstanceOf(ConnectionUrlError);
      if (directMcpErr instanceof ConnectionUrlError) {
        expect(directMcpErr.url).toBe(`http://${live.host}/api`);
        expect(directMcpErr.message).not.toContain(SECRET_PASS);
      }
    } finally {
      directMcp.teardown();
    }
    expect(networkHits).toBe(0);

    // 3. OpenAPI operation-level servers with embedded credentials are refused before network I/O.
    const { tools: credOpDefs } = await mountConnections([
      defineOpenApiConnection({
        name: 'op-server-cred',
        baseUrl: live.href,
        spec: {
          openapi: '3.1.0',
          paths: {
            '/secret': {
              get: {
                operationId: 'secretOp',
                servers: [{ url: withUserinfo('http', USER_PASS, live.host) }],
              },
            },
          },
        },
      }),
    ]);
    const opErr = await callFirstTool(credOpDefs).catch((e: unknown) => e);
    expect(opErr).toBeInstanceOf(AgentToolError);
    if (opErr instanceof AgentToolError) {
      expect(opErr.cause).toBeInstanceOf(ConnectionUrlError);
      if (opErr.cause instanceof ConnectionUrlError) {
        expect(opErr.cause.url).toBe(`http://${live.host}/secret`);
        expect(opErr.cause.message).not.toContain(SECRET_PASS);
      }
    }
    expect(networkHits).toBe(0);

    // 4. OpenAPI query apiKey on a 302 redirect NEVER leaks into ConnectionUrlError.url or .message.
    const { tools: queryRedirectDefs } = await mountConnections([
      defineOpenApiConnection({
        name: 'query-redir',
        baseUrl: live.href,
        token: () => SECRET_TOKEN,
        spec: {
          openapi: '3.1.0',
          paths: {
            '/redirect-query': {
              get: { operationId: 'redir', security: [{ qkey: [] }] },
            },
          },
          components: {
            securitySchemes: { qkey: { type: 'apiKey', in: 'query', name: 'api_key' } },
          },
        },
      }),
    ]);
    const redirErr = await callFirstTool(queryRedirectDefs).catch((e: unknown) => e);
    expect(redirErr).toBeInstanceOf(AgentToolError);
    if (redirErr instanceof AgentToolError) {
      expect(redirErr.cause).toBeInstanceOf(ConnectionUrlError);
      if (redirErr.cause instanceof ConnectionUrlError) {
        expect(redirErr.cause.url).toBe(`http://${live.host}/redirect-query`);
        expect(redirErr.cause.url).not.toContain(SECRET_TOKEN);
        expect(redirErr.cause.message).not.toContain(SECRET_TOKEN);
      }
    }

    // 5. Non-object OpenAPI spec URL error sanitizes query tokens out of Error.message.
    const nonObjErr = await mountConnections([
      defineOpenApiConnection({
        name: 'non-obj',
        spec: `http://${live.host}/non-object-spec?token=${SECRET_TOKEN}`,
      }),
    ]).catch((e: unknown) => e);
    expect(nonObjErr).toBeInstanceOf(Error);
    if (nonObjErr instanceof Error) {
      expect(nonObjErr.message).toContain(`http://${live.host}/non-object-spec`);
      expect(nonObjErr.message).not.toContain(SECRET_TOKEN);
    }

    // 6. SSE `event: endpoint` carrying embedded credentials or malformed credentials throws sanitized ConnectionUrlError.
    for (const ssePath of ['/sse-cred-endpoint', '/sse-bad-endpoint']) {
      const sse = new SseSession('sse-cred', 'inst-cred', {
        baseUrl: `http://${live.host}${ssePath}`,
        allowedHosts: new Set([live.host]),
        headers: {},
        timeoutMs: 1_000,
        maxResponseBytes: 1024,
      });
      try {
        const sseErr = await sse.ready().catch((e: unknown) => e);
        expect(sseErr).toBeInstanceOf(ConnectionUrlError);
        if (sseErr instanceof ConnectionUrlError) {
          expect(sseErr.message).not.toContain(SECRET_USER);
          expect(sseErr.message).not.toContain(SECRET_PASS);
          expect(sseErr.url).not.toContain(SECRET_USER);
          expect(sseErr.url).not.toContain(SECRET_PASS);
        }
      } finally {
        sse.close();
      }
    }
  });
});
