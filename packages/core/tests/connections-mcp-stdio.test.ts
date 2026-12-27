/**
 * Local stdio MCP connections mounted through `defineMcpClientConnection` and `mountConnections`.
 *
 * Uses a real child process speaking newline-delimited JSON-RPC 2.0 over stdin/stdout so process
 * group cleanup, descendant termination, declared-only env, timeouts, aborts, oversized/malformed
 * frames and stderr routing are proved against the real OS runtime.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import {
  ConnectionProcessError,
  ConnectionResponseTooLargeError,
  ConnectionTimeoutError,
  defineMcpClientConnection,
  mountConnections,
} from '../src/entrypoints/tools/connections';
import type { RuntimeToolDefinition } from '../src/tools/runtime-tool';
import { instanceOf, shaped } from './support/narrow';
import { reapAfterEachTest, trackPidFile } from './support/process-reaper';
import { processAlive } from './support/process-state';

reapAfterEachTest();

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'stitchkit-mcp-stdio-'));
  tempDirs.push(dir);
  return dir;
}

/** Write a real Bun-executable fake stdio MCP server script into `dir`. */
function writeFakeStdioServer(dir: string): string {
  const script = join(dir, 'fake-mcp-stdio.mjs');
  writeFileSync(
    script,
    `import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const pidFile = process.env.TEST_PID_FILE;
const childPidFile = process.env.TEST_CHILD_PID_FILE;
if (pidFile) writeFileSync(pidFile, String(process.pid));

if (process.env.TEST_STDERR_BANNER) {
  process.stderr.write(process.env.TEST_STDERR_BANNER);
}

let descendant;
if (childPidFile) {
  descendant = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], {
    stdio: 'ignore',
  });
  if (descendant.pid) writeFileSync(childPidFile, String(descendant.pid));
}

const answers = [];
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === undefined) {
    answers.push(req);
    return;
  }
  if (req.method === 'initialize') {
    const delayMs = Number(process.env.TEST_START_DELAY_MS ?? 0);
    setTimeout(() => send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'fake-stdio', version: '1.0.0' },
      },
    }), delayMs);
    return;
  }
  if (req.method === 'notifications/initialized') return;
  if (req.method === 'tools/list' && process.env.TEST_LIST === 'unreadable') {
    send({ jsonrpc: '2.0', id: req.id, result: {} });
    return;
  }
  if (req.method === 'tools/list' && process.env.TEST_LIST === 'endless') {
    send({ jsonrpc: '2.0', id: req.id, result: { tools: [], nextCursor: 'again' } });
    return;
  }
  if (req.method === 'tools/list' && process.env.TEST_LIST === 'pages') {
    const page = Number(req.params?.cursor ?? 0);
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        tools: [{ name: 'page-' + page, inputSchema: { type: 'object' } }],
        ...(page < 2 && { nextCursor: String(page + 1) }),
      },
    });
    return;
  }
  if (req.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        tools: [
          {
            name: 'info',
            description: 'Return process pid, cwd, env flag and echo',
            inputSchema: {
              type: 'object',
              properties: { mode: { type: 'string' }, delayMs: { type: 'number' } },
            },
          },
        ],
      },
    });
    return;
  }
  if (req.method === 'tools/call') {
    const args = req.params?.arguments ?? {};
    const mode = args.mode ?? 'ok';
    if (mode === 'ok') {
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                pid: process.pid,
                cwd: process.cwd(),
                secret: process.env.TEST_SECRET ?? null,
                ambientLeak: process.env.HOME ?? null,
              }),
            },
          ],
        },
      });
      return;
    }
    if (mode === 'asks') {
      // The same number the client used for its own call.
      send({ jsonrpc: '2.0', id: req.id, method: 'ping' });
      send({ jsonrpc: '2.0', id: 'roots', method: 'roots/list' });
      send({ jsonrpc: '2.0', method: 'notifications/message', params: { data: 'x' } });
      setTimeout(() => {
        send({
          jsonrpc: '2.0',
          id: req.id,
          result: { content: [{ type: 'text', text: JSON.stringify(answers) }] },
        });
      }, 60);
      return;
    }
    if (mode === 'hang') {
      return;
    }
    if (mode === 'slow') {
      setTimeout(() => {
        send({
          jsonrpc: '2.0',
          id: req.id,
          result: { content: [{ type: 'text', text: 'slow-done' }] },
        });
      }, Number(args.delayMs ?? 500));
      return;
    }
    if (mode === 'oversize') {
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: { content: [{ type: 'text', text: 'x'.repeat(4096) }] },
      });
      return;
    }
    if (mode === 'bad-json') {
      process.stderr.write('fatal protocol corruption\\n');
      process.stdout.write('{not valid json\\n');
      return;
    }
    if (mode === 'crash') {
      process.stderr.write('boom on stderr\\n');
      process.exit(42);
    }
  }
});
`,
    'utf8',
  );
  return script;
}

function callRaw(
  definition: RuntimeToolDefinition,
  input: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  // @ts-expect-error not what the type asks for: the test invokes the raw runtime tool handler
  const handler: (context: Record<string, unknown>) => Promise<unknown> =
    definition.handler;
  return handler({ input, params: undefined, source: 'cli', ...(signal && { signal }) });
}

function requireTool(
  definitions: readonly RuntimeToolDefinition[],
  name: string,
): RuntimeToolDefinition {
  const tool = definitions.find((entry) => entry.name === name);
  if (!tool) throw new Error(`tool ${name} was not mounted`);
  return tool;
}

async function waitGone(pid: number, timeoutMs = 2_000): Promise<boolean> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (!processAlive(pid)) return true;
    await Bun.sleep(20);
  }
  return !processAlive(pid);
}

function localServer(dir: string, env: Record<string, string> = {}) {
  const pidFile = join(dir, 'server.pid');
  trackPidFile(pidFile);
  return defineMcpClientConnection({
    name: 'local',
    transport: {
      command: process.execPath,
      args: [writeFakeStdioServer(dir)],
      cwd: dir,
      env: { ...env, TEST_PID_FILE: pidFile },
    },
  });
}

describe('local stdio MCP connections', () => {
  test('validates absolute command and cwd and rejects HTTP-only fields on stdio config', () => {
    const dir = makeTempDir();
    expect(() =>
      defineMcpClientConnection({
        name: 'rel-cmd',
        transport: { command: 'bin/mcp', args: [], cwd: dir },
      }),
    ).toThrow(/absolute/i);

    expect(() =>
      defineMcpClientConnection({
        name: 'rel-cwd',
        transport: { command: process.execPath, args: [], cwd: 'relative/dir' },
      }),
    ).toThrow(/absolute/i);

    // Type-level rejection of HTTP-only fields on stdio transport, plus runtime guard.
    expect(() =>
      defineMcpClientConnection({
        name: 'bad-token',
        // @ts-expect-error token is only valid on HTTP MCP connections
        transport: { command: process.execPath, args: [], cwd: dir },
        token: () => 'secret',
      }),
    ).toThrow(/token/i);

    expect(() =>
      defineMcpClientConnection({
        name: 'bad-hosts',
        // @ts-expect-error allowHosts is only valid on HTTP MCP connections
        transport: { command: process.execPath, args: [], cwd: dir },
        allowHosts: ['example.com'],
      }),
    ).toThrow(/allowHosts/i);

    expect(() =>
      defineMcpClientConnection({
        name: 'bad-catalog',
        // @ts-expect-error catalog is only valid on HTTP MCP connections
        transport: { command: process.execPath, args: [], cwd: dir },
        catalog: { load: () => undefined, store: () => undefined },
      }),
    ).toThrow(/catalog/i);
  });

  test('spawns one persistent process with declared-only env, reuses it across calls, and stops process and descendants on close', async () => {
    const dir = makeTempDir();
    const script = writeFakeStdioServer(dir);
    const pidFile = join(dir, 'server.pid');
    const childPidFile = join(dir, 'descendant.pid');
    trackPidFile(pidFile);
    trackPidFile(childPidFile);

    const stderrChunks: string[] = [];
    const connection = defineMcpClientConnection({
      name: 'local-files',
      transport: {
        command: process.execPath,
        args: [script],
        cwd: dir,
        env: {
          TEST_PID_FILE: pidFile,
          TEST_CHILD_PID_FILE: childPidFile,
          TEST_SECRET: 'declared-only-value',
          TEST_STDERR_BANNER: 'stdio-server-ready\n',
        },
        onStderr: (chunk) => stderrChunks.push(chunk),
      },
    });

    const mounted = await mountConnections([connection]);
    try {
      const infoTool = requireTool(mounted.tools, 'info');
      const first = shaped(
        await callRaw(infoTool, { mode: 'ok' }),
        z.object({
          pid: z.number().int().positive(),
          cwd: z.string(),
          secret: z.string(),
          ambientLeak: z.null(),
        }),
      );
      expect(first.cwd).toBe(dir);
      expect(first.secret).toBe('declared-only-value');
      expect(first.ambientLeak).toBeNull();

      const second = shaped(
        await callRaw(infoTool, { mode: 'ok' }),
        z.object({ pid: z.number().int().positive() }),
      );
      expect(second.pid).toBe(first.pid);
      expect(stderrChunks.join('')).toContain('stdio-server-ready');

      const descendantPid = Number(readFileSync(childPidFile, 'utf8').trim());
      expect(processAlive(first.pid)).toBe(true);
      expect(processAlive(descendantPid)).toBe(true);

      await mounted.close();
      // Idempotent second close
      await mounted.close();

      expect(await waitGone(first.pid)).toBe(true);
      expect(await waitGone(descendantPid)).toBe(true);

      // Calling after close refuses with ConnectionProcessError instead of respawning
      const afterClose = await callRaw(infoTool, { mode: 'ok' }).catch((e) => e);
      const processErr = instanceOf(afterClose, ConnectionProcessError);
      expect(processErr.reason).toBe('closed');
    } finally {
      await mounted.close();
    }
  });

  test('stops process on call timeout or abort, fails sibling in-flight calls with named error, and respawns on next call', async () => {
    const dir = makeTempDir();
    const script = writeFakeStdioServer(dir);
    const pidFile = join(dir, 'server.pid');
    trackPidFile(pidFile);

    const connection = defineMcpClientConnection({
      name: 'timeout-stdio',
      limits: { call: { timeoutMs: 120 } },
      transport: {
        command: process.execPath,
        args: [script],
        cwd: dir,
        env: { TEST_PID_FILE: pidFile },
      },
    });

    const mounted = await mountConnections([connection]);
    try {
      const infoTool = requireTool(mounted.tools, 'info');
      const initial = shaped(
        await callRaw(infoTool, { mode: 'ok' }),
        z.object({ pid: z.number().int().positive() }),
      );

      // Two concurrent calls: one hangs past call.timeoutMs, sibling started after it is still in flight.
      const hangingCall = callRaw(infoTool, { mode: 'hang' }).catch((e) => e);
      await Bun.sleep(40);
      const siblingCall = callRaw(infoTool, { mode: 'slow', delayMs: 2_000 }).catch(
        (e) => e,
      );

      const [hangErr, siblingErr] = await Promise.all([hangingCall, siblingCall]);
      expect(hangErr).toBeInstanceOf(ConnectionTimeoutError);
      const siblingProcessErr = instanceOf(siblingErr, ConnectionProcessError);
      expect(siblingProcessErr.reason).toBe('process-reset');
      expect(await waitGone(initial.pid)).toBe(true);

      // Next call transparently respawns a fresh process.
      const recovered = shaped(
        await callRaw(infoTool, { mode: 'ok' }),
        z.object({ pid: z.number().int().positive() }),
      );
      expect(recovered.pid).not.toBe(initial.pid);

      // Caller abort also stops the process and fails sibling calls cleanly.
      const abortController = new AbortController();
      const abortedCall = callRaw(
        infoTool,
        { mode: 'hang' },
        abortController.signal,
      ).catch((e) => e);
      const abortSibling = callRaw(infoTool, { mode: 'slow', delayMs: 2_000 }).catch(
        (e) => e,
      );
      await Bun.sleep(20);
      abortController.abort(new Error('caller-cancelled'));
      const [abortErr, abortSiblingErr] = await Promise.all([abortedCall, abortSibling]);
      expect(instanceOf(abortErr, Error).message).toContain('caller-cancelled');
      expect(instanceOf(abortSiblingErr, ConnectionProcessError).reason).toBe(
        'process-reset',
      );
      expect(await waitGone(recovered.pid)).toBe(true);
    } finally {
      await mounted.close();
    }
  });

  test('closes process on oversized line, invalid JSON frame, or crash and attaches stderr tail by default', async () => {
    const dir = makeTempDir();
    const script = writeFakeStdioServer(dir);
    const pidFile = join(dir, 'server.pid');
    trackPidFile(pidFile);

    const connection = defineMcpClientConnection({
      name: 'bounded-stdio',
      limits: { call: { maxResponseBytes: 512, timeoutMs: 2_000 } },
      transport: {
        command: process.execPath,
        args: [script],
        cwd: dir,
        env: { TEST_PID_FILE: pidFile },
      },
    });

    const mounted = await mountConnections([connection]);
    try {
      const infoTool = requireTool(mounted.tools, 'info');

      // 1) Oversized line fails with ConnectionResponseTooLargeError and stops the process.
      const firstPid = Number(readFileSync(pidFile, 'utf8').trim());
      const oversizeErr = await callRaw(infoTool, { mode: 'oversize' }).catch((e) => e);
      expect(oversizeErr).toBeInstanceOf(ConnectionResponseTooLargeError);
      expect(await waitGone(firstPid)).toBe(true);

      // 2) Invalid JSON line fails with ConnectionProcessError('invalid-frame') and includes stderr tail.
      const badJsonErr = await callRaw(infoTool, { mode: 'bad-json' }).catch((e) => e);
      const frameErr = instanceOf(badJsonErr, ConnectionProcessError);
      expect(frameErr.reason).toBe('invalid-frame');
      expect(frameErr.stderrTail).toContain('fatal protocol corruption');

      // 3) Unexpected process crash fails with ConnectionProcessError('exited') and stderr tail.
      const crashErr = await callRaw(infoTool, { mode: 'crash' }).catch((e) => e);
      const exitErr = instanceOf(crashErr, ConnectionProcessError);
      expect(exitErr.reason).toBe('exited');
      expect(exitErr.exitCode).toBe(42);
      expect(exitErr.stderrTail).toContain('boom on stderr');

      // 4) Subsequent call recovers on a fresh process.
      const recovered = shaped(
        await callRaw(infoTool, { mode: 'ok' }),
        z.object({ pid: z.number().int().positive() }),
      );
      expect(recovered.pid).not.toBe(firstPid);
    } finally {
      await mounted.close();
    }
  });

  test('answers a request of the server, whose number may be the number of our own call', async () => {
    const dir = makeTempDir();
    const mounted = await mountConnections([localServer(dir)]);
    try {
      const answers = await callRaw(requireTool(mounted.tools, 'info'), { mode: 'asks' });
      expect(answers).toEqual([
        { jsonrpc: '2.0', id: expect.any(Number), result: {} },
        {
          jsonrpc: '2.0',
          id: 'roots',
          error: { code: -32601, message: 'Method not found' },
        },
      ]);
    } finally {
      await mounted.close();
    }
  });

  test('leaves no process behind when the tools list cannot be used', async () => {
    for (const list of ['unreadable', 'endless']) {
      const dir = makeTempDir();
      const failure = await mountConnections([
        localServer(dir, { TEST_LIST: list }),
      ]).catch((error) => error);
      expect(instanceOf(failure, Error).message).toMatch(/tools list/);
      expect(await waitGone(Number(readFileSync(join(dir, 'server.pid'), 'utf8')))).toBe(
        true,
      );
    }
  });

  test('reads every page of the tools list', async () => {
    const mounted = await mountConnections([
      localServer(makeTempDir(), { TEST_LIST: 'pages' }),
    ]);
    try {
      expect(mounted.tools.map((tool) => tool.name)).toEqual([
        'page-0',
        'page-1',
        'page-2',
      ]);
    } finally {
      await mounted.close();
    }
  });

  test('reads every page of the tools list over HTTP too', async () => {
    const Rpc = z.object({
      id: z.number().optional(),
      method: z.string(),
      params: z.object({ cursor: z.string().optional() }).optional(),
    });
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        const rpc = Rpc.parse(await request.json());
        if (rpc.id === undefined) return new Response(null, { status: 202 });
        const page = rpc.params?.cursor ?? 'first';
        const result =
          rpc.method === 'initialize'
            ? { protocolVersion: '2025-03-26', capabilities: { tools: {} } }
            : {
                tools: [{ name: page, inputSchema: { type: 'object' } }],
                ...(page === 'first' && { nextCursor: 'last' }),
              };
        return Response.json({ jsonrpc: '2.0', id: rpc.id, result });
      },
    });
    try {
      const { tools } = await mountConnections([
        defineMcpClientConnection({
          name: 'remote',
          transport: { url: `http://127.0.0.1:${server.port}/mcp` },
        }),
      ]);
      expect(tools.map((tool) => tool.name)).toEqual(['first', 'last']);
    } finally {
      await server.stop(true);
    }
  });

  test('a call cancelled while the process starts does not fail the call beside it', async () => {
    const dir = makeTempDir();
    const mounted = await mountConnections([
      localServer(dir, { TEST_START_DELAY_MS: '150' }),
    ]);
    try {
      const info = requireTool(mounted.tools, 'info');
      await callRaw(info, { mode: 'crash' }).catch(() => undefined);
      const controller = new AbortController();
      const cancelled = callRaw(info, { mode: 'ok' }, controller.signal).catch((e) => e);
      const beside = callRaw(info, { mode: 'ok' });
      await Bun.sleep(30);
      controller.abort(new Error('caller-cancelled'));
      expect(instanceOf(await cancelled, Error).message).toContain('caller-cancelled');
      expect(await beside).toMatchObject({ pid: expect.any(Number) });
    } finally {
      await mounted.close();
    }
  });

  test('close during a start ends the waiting call and the process', async () => {
    const dir = makeTempDir();
    const mounted = await mountConnections([
      localServer(dir, { TEST_START_DELAY_MS: '150' }),
    ]);
    const info = requireTool(mounted.tools, 'info');
    await callRaw(info, { mode: 'crash' }).catch(() => undefined);
    const waiting = callRaw(info, { mode: 'ok' }).catch((e) => e);
    await Bun.sleep(80);
    await mounted.close();
    expect(instanceOf(await waiting, ConnectionProcessError).reason).toBe('closed');
    expect(await waitGone(Number(readFileSync(join(dir, 'server.pid'), 'utf8')))).toBe(
      true,
    );
  });
});
