import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { ApiError, createHttpClient } from '../src/entrypoints';
import { createCli, createCliInvoker, defineCliCommand } from '../src/entrypoints/cli';
import { AppError } from '../src/entrypoints/contract';
import {
  createServer,
  createUnixClientTransport,
  errorResponse,
  UnixClientTransportError,
} from '../src/entrypoints/server';
import { shaped } from './support/narrow';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sk-nat-unix-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('native CLI command unix transport & ApiError projection', () => {
  test('missing unix socket exits 9 with UNIX_CONNECT_FAILED (with and without errors mapping) on createCli and createCliInvoker', async () => {
    const missingSocket = join(makeTempDir(), 'absent.sock');
    const socketCommand = defineCliCommand({
      name: 'status',
      description: 'Read status over local unix socket',
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
      handler: async () => {
        const transport = createUnixClientTransport({ socketPath: missingSocket });
        try {
          const http = createHttpClient({
            baseUrl: 'http://app',
            fetch: transport.fetch,
            retry: { limit: 0 },
          });
          return await http.get<{ ok: boolean }>('/v1/status');
        } finally {
          await transport.close();
        }
      },
    });

    // Without errors mapping
    let stderr = '';
    let exitCode = -1;
    await createCli({
      name: 'app',
      version: '0.0.0',
      commands: [socketCommand],
      argv: ['status', '--json'],
      stdout: () => undefined,
      stderr: (s) => {
        stderr += s;
      },
      exit: (c) => {
        exitCode = c;
      },
    });
    const payload = shaped(
      JSON.parse(stderr.trim()),
      z.looseObject({ error: z.string(), retryable: z.boolean() }),
    );
    expect(exitCode).toBe(9);
    expect(payload.error).toBe('UNIX_CONNECT_FAILED');
    expect(payload.retryable).toBe(true);

    // With errors mapping (unmappedCode must NOT swallow UNIX_CONNECT_FAILED before unix classification)
    let stderrMapped = '';
    let exitMapped = -1;
    await createCli({
      name: 'app',
      version: '0.0.0',
      commands: [socketCommand],
      errors: {
        codeMap: { CONNECTION_REQUEST_FAILED: 'upstream_failed' },
        unmappedCode: 'framework_fallback',
      },
      argv: ['status', '--json'],
      stdout: () => undefined,
      stderr: (s) => {
        stderrMapped += s;
      },
      exit: (c) => {
        exitMapped = c;
      },
    });
    expect(exitMapped).toBe(9);
    expect(JSON.parse(stderrMapped.trim()).error).toBe('UNIX_CONNECT_FAILED');

    // createCliInvoker matches createCli
    const invoker = await createCliInvoker({
      name: 'app',
      commands: [socketCommand],
    });
    const invoked = await invoker.invoke('status', {});
    expect(invoked.ok).toBe(false);
    expect(invoked.exitCode).toBe(9);
    expect(invoked.error?.code).toBe('UNIX_CONNECT_FAILED');
  });

  test('unix socket returning 403 application code preserves code and message on createCli and createCliInvoker', async () => {
    const socketPath = join(makeTempDir(), 'ctrl.sock');
    const handle = createServer({
      unix: socketPath,
      services: [],
      rawRoutes: [
        {
          method: 'GET',
          path: '/v1/status',
          handler: () =>
            errorResponse(
              new AppError('WINDOW_CONTROL_DISABLED', {
                message: 'Window control is off',
                status: 403,
              }),
            ),
        },
      ],
    });
    try {
      const socketCommand = defineCliCommand({
        name: 'status',
        description: 'Read status over local unix socket',
        input: z.object({}),
        output: z.object({ ok: z.boolean() }),
        handler: async () => {
          const transport = createUnixClientTransport({ socketPath });
          try {
            const http = createHttpClient({
              baseUrl: 'http://app',
              fetch: transport.fetch,
              retry: { limit: 0 },
            });
            return await http.get<{ ok: boolean }>('/v1/status');
          } finally {
            await transport.close();
          }
        },
      });

      let stderr = '';
      let exitCode = -1;
      await createCli({
        name: 'app',
        version: '0.0.0',
        commands: [socketCommand],
        argv: ['status', '--json'],
        stdout: () => undefined,
        stderr: (s) => {
          stderr += s;
        },
        exit: (c) => {
          exitCode = c;
        },
      });
      expect(exitCode).toBe(1);
      expect(JSON.parse(stderr.trim())).toMatchObject({
        error: 'WINDOW_CONTROL_DISABLED',
        retryable: false,
        details: { message: 'Window control is off' },
      });

      const invoker = await createCliInvoker({
        name: 'app',
        commands: [socketCommand],
      });
      const invoked = await invoker.invoke('status', {});
      expect(invoked.ok).toBe(false);
      expect(invoked.exitCode).toBe(1);
      expect(invoked.error?.code).toBe('WINDOW_CONTROL_DISABLED');
    } finally {
      await handle.shutdown();
    }
  });

  test('possibly-dispatched UnixClientTransportError inside ApiError (including REQUEST_TIMEOUT) exits 10', async () => {
    const cmd = defineCliCommand({
      name: 'poke',
      description: 'Simulate mid-flight unix timeout',
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
      handler: () => {
        const unixErr = new UnixClientTransportError(
          'UNIX_HEADERS_TIMEOUT',
          'Timed out waiting for response headers',
          'possibly-dispatched',
          { socketPath: '/tmp/app.sock' },
        );
        throw new ApiError('REQUEST_TIMEOUT', {
          status: 0,
          message: 'Request timed out',
          cause: unixErr,
        });
      },
    });

    const invoker = await createCliInvoker({ name: 'app', commands: [cmd] });
    const res = await invoker.invoke('poke', {});
    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(10);
    expect(res.error?.code).toBe('UNIX_HEADERS_TIMEOUT');
    expect(res.error?.retryable).toBe(false);
  });

  test('UnixClientTransportError.is and instanceof recognize cross-chunk brand, hide brand from JSON, and reject Object.create fakes', () => {
    const err = new UnixClientTransportError(
      'UNIX_CONNECT_FAILED',
      'connect ENOENT',
      'not-dispatched',
      { socketPath: '/tmp/s.sock' },
    );
    expect(UnixClientTransportError.is(err)).toBe(true);
    expect(err instanceof UnixClientTransportError).toBe(true);
    expect(Object.keys(err)).not.toContain('stitchkit.UnixClientTransportError');
    expect(JSON.stringify(err)).not.toContain('stitchkit.UnixClientTransportError');

    // Simulated cross-chunk instance carrying only the global brand symbol as an own property
    const crossChunk = Object.assign(new Error('from another chunk'), {
      name: 'UnixClientTransportError',
      code: 'UNIX_CONNECT_FAILED',
      delivery: 'not-dispatched',
    });
    Object.defineProperty(crossChunk, Symbol.for('stitchkit.UnixClientTransportError'), {
      value: true,
    });
    expect(UnixClientTransportError.is(crossChunk)).toBe(true);
    expect(crossChunk instanceof UnixClientTransportError).toBe(true);

    // Negative control: prototype-delegated Object.create(err) is rejected
    const protoFake = Object.create(err);
    expect(UnixClientTransportError.is(protoFake)).toBe(false);
    expect(protoFake instanceof UnixClientTransportError).toBe(false);
    expect(UnixClientTransportError.is(null)).toBe(false);
    expect(UnixClientTransportError.is(new Error('plain'))).toBe(false);
  });
});
