import { expect, test } from 'bun:test';
import { z } from 'zod';
import { AppError, defineContract } from '../src/entrypoints/contract';
import { createHandler, implement, type LoggingConfig } from '../src/entrypoints/server';

const service = implement(
  defineContract(
    { prefix: 'records' },
    {
      read: {
        method: 'GET',
        path: '/:id',
        desc: 'Read',
        params: z.object({ id: z.string() }),
        output: z.string(),
      },
    },
  ),
  {
    read: ({ params }) => {
      if (params.id === 'SECRET_fail') throw new Error('Failure');
      return params.id;
    },
  },
);
const peer = { requestIP: () => ({ address: '192.0.2.87' }) };
const request = (path: string, method = 'GET') =>
  new Request(`http://local${path}?q=SECRET_query`, {
    method,
    headers: { cookie: 'sid=SECRET_cookie', authorization: 'Bearer SECRET_auth' },
  });
function sink(lines: unknown[]) {
  const capture = (msg: string, fields?: Record<string, unknown>) => {
    if (fields) lines.push({ msg, fields });
  };
  return { debug: capture, info: capture, error: capture, warn: capture };
}

test('logger defaults expose pathname on both lines and includeIp can be disabled independently', async () => {
  for (const includeIp of [undefined, false]) {
    const lines: unknown[] = [];
    const handler = createHandler({
      services: [],
      logging: { logger: sink(lines), includeIp },
    });
    expect((await handler(request('/SECRET_path'), peer)).status).toBe(404);
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      const text = JSON.stringify(line);
      expect(text).toContain('/SECRET_path');
      expect(text).not.toMatch(/SECRET_(query|auth|cookie)/);
      expect(text.includes('192.0.2.87')).toBe(includeIp !== false);
    }
  }
});

test('template path and includeIp protect format, logger and enrich output from ingress through completion', async () => {
  for (const format of ['json', 'pretty', 'custom'] as const) {
    const lines: unknown[] = [];
    const original = console.log;
    console.log = (line: unknown) => {
      lines.push(format === 'json' ? JSON.parse(String(line)) : line);
    };
    try {
      const logging: LoggingConfig = {
        path: 'template',
        includeIp: false,
        ...(format === 'custom' ? { logger: sink(lines) } : { format }),
        skip: (_req, url) => url.pathname === '/skip',
        enrich: () => ({ path: 'SECRET_forged', ip: '192.0.2.87', note: { ok: true } }),
      };
      const handler = createHandler({
        services: [service],
        logging,
        traceId: () => 'trace-42',
        hooks: {
          onRequest: (req) =>
            req.url.includes('SECRET_early')
              ? new Response(null, { status: 401 })
              : undefined,
        },
        rawRoutes: [
          { method: 'GET', path: '/raw/:id', handler: () => new Response('ok') },
          {
            method: 'GET',
            path: '/raw-fail/*rest',
            handler: () => {
              throw new AppError('INTERNAL_SERVER_ERROR', {
                message: 'failed',
                status: 500,
              });
            },
          },
        ],
      });
      for (const [path, status, route] of [
        ['/records/SECRET_a', 200, '/records/:id'],
        ['/records/SECRET_b', 200, '/records/:id'],
        ['/records/SECRET_fail', 500, '/records/:id'],
        ['/SECRET_missing', 404, 'unmatched'],
        ['/records/SECRET_early', 401, 'unmatched'],
        ['/raw/SECRET_raw', 200, '/raw/:id'],
        ['/raw-fail/SECRET_raw', 500, '/raw-fail/*rest'],
      ] as const) {
        lines.length = 0;
        const response = await handler(request(path), peer);
        expect(response.status).toBe(status);
        expect(lines).toHaveLength(format === 'json' ? 1 : 2);
        expect(JSON.stringify(lines)).not.toMatch(/SECRET|192\.0\.2\.87/);
        if (format !== 'json') expect(JSON.stringify(lines[0])).toContain('unmatched');
        const text = JSON.stringify(lines.at(-1));
        for (const part of ['GET', String(status), 'trace-42', route])
          expect(text).toContain(part);
        if (format === 'pretty') expect(text).toMatch(/\d+(?:µs|ms)/);
        else {
          const fields = {
            method: 'GET',
            path: route,
            traceId: 'trace-42',
            status,
            durationMs: expect.any(Number),
            note: { ok: true },
          };
          expect(lines.at(-1)).toMatchObject(format === 'custom' ? { fields } : fields);
          expect(text).not.toContain('"ip"');
        }
      }
      lines.length = 0;
      await handler(request('/skip'), peer);
      expect(lines).toHaveLength(0);
    } finally {
      console.log = original;
    }
  }
});

test('template mode keeps IP by default and isolates throwing request sinks', async () => {
  const lines: unknown[] = [];
  const fail = (msg: string, fields?: Record<string, unknown>) => {
    lines.push([msg, fields]);
    throw new Error('sink');
  };
  const handler = createHandler({
    services: [service],
    logging: {
      path: 'template',
      logger: { debug: fail, info: fail, warn: fail, error: fail },
    },
  });
  expect((await handler(request('/records/SECRET_fail'), peer)).status).toBe(500);
  expect(lines).toHaveLength(2);
  expect(JSON.stringify(lines)).toContain('192.0.2.87');
  expect(JSON.stringify(lines)).not.toContain('SECRET');
});

test('failed OPTIONS write exactly one private completion across all request sinks', async () => {
  for (const format of ['json', 'pretty', 'custom'] as const) {
    const lines: unknown[] = [];
    const original = console.log;
    console.log = (line: unknown) => {
      lines.push(format === 'json' ? JSON.parse(String(line)) : line);
    };
    try {
      const levels: string[] = [];
      const record =
        (level: string) => (msg: string, fields?: Record<string, unknown>) => {
          levels.push(level);
          lines.push({ msg, ...fields });
        };
      const logger = {
        debug: record('debug'),
        info: record('info'),
        warn: record('warn'),
        error: record('error'),
      };
      const handler = createHandler({
        services: [],
        traceId: () => 'trace-42',
        logging: {
          path: 'template',
          includeIp: false,
          ...(format === 'custom' ? { logger } : { format }),
          enrich: (_req, _url, { status }) => ({ outcome: status }),
        },
        rawRoutes: [
          {
            method: 'OPTIONS',
            path: '/probe/:token',
            handler: () => new Response(null, { status: 403 }),
          },
        ],
        hooks: {
          onRequest: (req) =>
            req.url.includes('SECRET_early')
              ? new Response(null, { status: 503 })
              : undefined,
        },
      });
      for (const [path, status, level, route] of [
        ['/probe/SECRET_raw', 403, 'warn', '/probe/:token'],
        ['/SECRET_early', 503, 'error', 'unmatched'],
      ] as const) {
        lines.length = 0;
        levels.length = 0;
        const response = await handler(request(path, 'OPTIONS'), peer);
        expect(response.status).toBe(status);
        expect(lines).toHaveLength(1);
        const text = JSON.stringify(lines);
        expect(text).not.toMatch(/SECRET|192\.0\.2\.87|"ip"/);
        for (const part of ['OPTIONS', route, 'trace-42', String(status)])
          expect(text).toContain(part);
        if (format === 'custom') expect(levels).toEqual([level]);
        if (format === 'json') expect(lines[0]).toMatchObject({ level });
        if (format !== 'pretty') {
          expect(lines[0]).toMatchObject({
            status,
            durationMs: expect.any(Number),
            outcome: status,
          });
        }
      }
    } finally {
      console.log = original;
    }
  }
});

test('OPTIONS keep successful preflights quiet and record failures independently of audit', async () => {
  const lines: unknown[] = [];
  const audited: (number | undefined)[] = [];
  const filtered: string[] = [];
  const handler = createHandler({
    services: [],
    observability: {
      includePayload: false,
      complete: ({ statusCode }) => audited.push(statusCode),
    },
    logging: {
      logger: sink(lines),
      skip: (_req, url) => {
        filtered.push(url.pathname);
        return url.pathname === '/skip';
      },
    },
    cors: {
      origin: (origin) => {
        if (origin === 'https://ok.test') return { credentials: true };
        throw new Error('unavailable');
      },
    },
  });
  for (const [path, origin, status] of [
    ['/ok', 'ok', 204],
    ['/skip', 'bad', 500],
    ['/favicon.ico', 'bad', 500],
    ['/fail', 'bad', 500],
  ] as const) {
    const req = new Request(`https://api.test${path}`, {
      method: 'OPTIONS',
      headers: { origin: `https://${origin}.test` },
    });
    expect((await handler(req)).status).toBe(status);
  }
  expect(audited).toEqual([204, 500, 500, 500]);
  expect(filtered).toEqual(['/skip', '/fail']);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({
    fields: { method: 'OPTIONS', path: '/fail', status: 500 },
  });
});
