import { describe, expect, spyOn, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { AppError } from '../src/entrypoints/contract';
import {
  createManagedFileBoundary,
  type ManagedFileBoundary,
  ManagedFileError,
} from '../src/files/boundary';
import * as pinnedHttp from '../src/internal/pinned-http';
import { mountAgent } from '../src/tools/agent';
import { listToolNames } from '../src/tools/list-names';
import { buildToolManifest } from '../src/tools/manifest';
import { buildMcpServer } from '../src/tools/mcp/mount';
import { defineWaitTool } from '../src/tools/operations/define-wait-tool';
import { defineDownloadTool } from '../src/tools/transfer/define-download-tool';
import { defineUploadTool } from '../src/tools/transfer/define-upload-tool';
import { mountDownload } from '../src/tools/transfer/mount-download';
import { mountUpload } from '../src/tools/transfer/mount-upload';
import { summarizeTransports } from '../src/tools/transports';

async function connect(server: McpServer): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'managed-native-test', version: '1' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

function executable(tools: ReturnType<typeof mountAgent>, name: string) {
  const execute = tools[name]?.execute;
  if (!execute) throw new Error(`expected executable tool ${name}`);
  return execute;
}

function rejectingFiles(error: ManagedFileError): ManagedFileBoundary {
  return {
    read: async () => {
      throw error;
    },
    write: async () => {
      throw error;
    },
  };
}

function resultText(result: Awaited<ReturnType<Client['callTool']>>): string {
  const first = result.content[0];
  if (first?.type !== 'text') throw new Error('expected MCP text result');
  return first.text;
}

const WaitInputSchema = z.object({ id: z.string() });
const WaitStateSchema = z.object({ id: z.string(), status: z.enum(['DONE', 'FAILED']) });

describe('managed generic native tools', () => {
  test('wait shares one definition across MCP, Agent, lifecycle, hooks and introspection', async () => {
    let polls = 0;
    const phases: string[] = [];
    const wait = defineWaitTool({
      name: 'wait_for_job',
      description: 'Wait for a job',
      identity: { serviceName: 'jobs', action: 'waitForJob', scope: 'user' },
      input: WaitInputSchema,
      state: WaitStateSchema,
      poll: async ({ id }, context) => {
        const source = context.source;
        void source;
        polls += 1;
        return WaitStateSchema.parse({ id, status: 'DONE' });
      },
      done: (state) => state.status !== 'FAILED',
      backoff: [0],
      render: (state) => ({ text: `job ${state.id}: ${state.status}`, isError: false }),
    });

    expect(buildToolManifest({ runtimeTools: [wait], transport: 'MCP' })).toEqual([
      expect.objectContaining({
        name: 'wait_for_job',
        inputSchema: expect.objectContaining({ type: 'object' }),
      }),
    ]);
    expect(listToolNames({ runtimeTools: [wait] })).toEqual([
      {
        name: 'wait_for_job',
        service: 'jobs',
        method: 'waitForJob',
        kind: 'runtime',
        expose: ['MCP', 'AGENT'],
      },
    ]);
    expect(summarizeTransports({ runtimeTools: [wait] }).totals).toEqual({
      HTTP: 0,
      MCP: 1,
      AGENT: 1,
      CLI: 0,
    });

    const server = buildMcpServer(
      {
        serverInfo: { name: 'managed-native', version: '1' },
        services: [],
        context: () => ({ userId: 'u1' }),
        runtimeTools: [wait],
        access: {
          gate: {
            beforeHandle: (context, endpoint) => {
              expect(context.userId).toBe('u1');
              expect(endpoint).toMatchObject({ serviceName: 'jobs', key: 'waitForJob' });
              phases.push('lifecycle');
            },
          },
        },
        hooks: {
          beforeToolCall: () => void phases.push('before'),
          afterToolCall: ({ result }) =>
            void phases.push(result.ok ? 'success' : result.code),
        },
      },
      undefined,
    );
    const client = await connect(server);
    const mcp = await client.callTool({
      name: 'wait_for_job',
      arguments: { id: 'mcp-job' },
    });
    expect(mcp.structuredContent).toEqual({ id: 'mcp-job', status: 'DONE' });
    expect(mcp.content).toEqual([{ type: 'text', text: 'job mcp-job: DONE' }]);
    expect(phases).toEqual(['before', 'lifecycle', 'success']);

    const agent = mountAgent([], {
      access: { open: 'local-operator' },
      runtimeTools: [wait],
    });
    expect(
      await executable(agent, 'wait_for_job')(
        { id: 'agent-job' },
        { toolCallId: 'agent-job', messages: [], context: undefined },
      ),
    ).toEqual({ id: 'agent-job', status: 'DONE' });
    expect(polls).toBe(2);
    await client.close();
  });

  test('lifecycle rejects an effectful managed call before its operation runs', async () => {
    let polls = 0;
    const terminal: string[] = [];
    const wait = defineWaitTool({
      description: 'Wait under a denied scope',
      identity: { serviceName: 'jobs', action: 'wait', scope: 'admin' },
      input: WaitInputSchema,
      state: WaitStateSchema,
      poll: async ({ id }) => {
        polls += 1;
        return WaitStateSchema.parse({ id, status: 'DONE' });
      },
      done: () => true,
    });
    const client = await connect(
      buildMcpServer(
        {
          serverInfo: { name: 'managed-native', version: '1' },
          services: [],
          runtimeTools: [wait],
          access: {
            gate: {
              beforeHandle: () => {
                throw new AppError('FORBIDDEN', { message: 'Denied', status: 403 });
              },
            },
          },
          hooks: {
            afterToolCall: ({ result }) =>
              void terminal.push(result.ok ? 'success' : result.code),
          },
        },
        undefined,
      ),
    );

    const result = await client.callTool({ name: 'wait', arguments: { id: 'blocked' } });
    expect(result.isError).toBe(true);
    expect(polls).toBe(0);
    expect(terminal).toEqual(['FORBIDDEN']);
    await client.close();
  });

  test('wait cancellation interrupts the current sleep and performs no later poll', async () => {
    let polls = 0;
    const controller = new AbortController();
    const wait = defineWaitTool({
      description: 'Cancellable wait',
      identity: { serviceName: 'jobs', action: 'wait' },
      input: WaitInputSchema,
      state: WaitStateSchema,
      poll: async ({ id }) => {
        polls += 1;
        return WaitStateSchema.parse({ id, status: 'FAILED' });
      },
      done: () => false,
      backoff: [60],
    });
    const pending = wait.handler({
      params: undefined,
      input: { id: 'cancelled' },
      source: 'mcp',
      signal: controller.signal,
    });
    await Promise.resolve();
    controller.abort(new Error('cancelled by caller'));

    await expect(pending).rejects.toThrow('cancelled by caller');
    expect(polls).toBe(1);
  });

  test('download validates neutral output and forwards cancellation to guarded fetch', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sk-managed-download-'));
    const files = await createManagedFileBoundary({ root: dir });
    let fetchSignal: AbortSignal | null | undefined;
    const spy = spyOn(pinnedHttp, 'requestPinned').mockImplementation(
      async (
        _url: URL,
        _resolved: { address: string; family: 4 | 6 },
        signal?: AbortSignal,
      ) => {
        fetchSignal = signal;
        // The caller may already have cancelled before this hop opened.
        if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('aborted'));
        return new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener(
            'abort',
            () => reject(signal?.reason ?? new Error('aborted')),
            { once: true },
          );
        });
      },
    );
    try {
      const download = defineDownloadTool({
        description: 'Download a URL',
        identity: { serviceName: 'files', action: 'download' },
        input: z.object({ url: z.url() }),
        resolveUrl: ({ url }) => url,
        files,
        allowPrivateHosts: true,
      });
      const controller = new AbortController();
      const pending = download.handler({
        params: undefined,
        input: { url: 'https://127.0.0.1/file.png' },
        source: 'mcp',
        signal: controller.signal,
      });
      await Promise.resolve();
      controller.abort(new Error('download cancelled'));

      await expect(pending).rejects.toThrow('download cancelled');
      expect(fetchSignal?.aborted).toBe(true);
    } finally {
      spy.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('upload is a typed managed operation on MCP and Agent', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sk-managed-upload-'));
    await writeFile(join(dir, 'mcp.png'), 'mcp');
    await writeFile(join(dir, 'agent.png'), 'agent');
    const files = await createManagedFileBoundary({ root: dir });
    const calls: Array<{ path: string; source: string; aborted: boolean }> = [];
    const upload = defineUploadTool({
      description: 'Upload a local file',
      identity: { serviceName: 'files', action: 'upload', scope: 'user' },
      output: z.object({ url: z.url() }),
      files,
      upload: async (file, context) => {
        calls.push({
          path: file.ref.path,
          source: context.source,
          aborted: context.signal?.aborted ?? false,
        });
        return { url: `https://example.com/${file.ref.path}` };
      },
    });
    const client = await connect(
      buildMcpServer(
        {
          access: { open: 'local-operator' },
          serverInfo: { name: 'managed-native', version: '1' },
          services: [],
          runtimeTools: [upload],
        },
        undefined,
      ),
    );
    const mcp = await client.callTool({ name: 'upload', arguments: { path: 'mcp.png' } });
    expect(mcp.structuredContent).toEqual({ url: 'https://example.com/mcp.png' });

    const agent = mountAgent([], {
      access: { open: 'local-operator' },
      runtimeTools: [upload],
    });
    expect(
      await executable(agent, 'upload')(
        { path: 'agent.png' },
        { toolCallId: 'upload', messages: [], context: undefined },
      ),
    ).toEqual({ url: 'https://example.com/agent.png' });
    expect(calls).toEqual([
      { path: 'mcp.png', source: 'mcp', aborted: false },
      { path: 'agent.png', source: 'agent', aborted: false },
    ]);
    await client.close();
    await rm(dir, { recursive: true, force: true });
  });

  test('managed factories preserve safe file codes on MCP/Agent and scrub internal IO', async () => {
    const internalCause = new ManagedFileError(
      'FILE_IO_ERROR',
      'EACCES /srv/private/application-root/file.bin',
    );
    const observed: unknown[] = [];
    const safeDefinition = defineUploadTool({
      name: 'safe_upload',
      description: 'Safe managed failure',
      identity: { serviceName: 'files', action: 'safeUpload' },
      output: z.object({ ok: z.boolean() }),
      files: rejectingFiles(
        new ManagedFileError(
          'FILE_NOT_FOUND',
          'missing at /srv/private/application-root/file.bin',
        ),
      ),
      upload: async () => ({ ok: true }),
    });
    const internalDefinition = defineUploadTool({
      name: 'internal_upload',
      description: 'Internal managed failure',
      identity: { serviceName: 'files', action: 'internalUpload' },
      output: z.object({ ok: z.boolean() }),
      files: rejectingFiles(internalCause),
      upload: async () => ({ ok: true }),
    });
    const log = spyOn(console, 'error').mockImplementation(() => undefined);
    const client = await connect(
      buildMcpServer(
        {
          access: { open: 'local-operator' },
          serverInfo: { name: 'managed-errors', version: '1' },
          services: [],
          runtimeTools: [safeDefinition, internalDefinition],
          hooks: {
            onToolError: ({ error }) => {
              observed.push(error);
            },
          },
        },
        undefined,
      ),
    );
    try {
      const mcpSafe = await client.callTool({
        name: 'safe_upload',
        arguments: { path: 'file.bin' },
      });
      expect(mcpSafe.isError).toBe(true);
      expect(resultText(mcpSafe)).toContain('"error": "FILE_NOT_FOUND"');
      expect(resultText(mcpSafe)).not.toContain('/srv/private');

      const agent = mountAgent([], {
        access: { open: 'local-operator' },
        runtimeTools: [safeDefinition, internalDefinition],
      });
      await expect(
        executable(agent, 'safe_upload')(
          { path: 'file.bin' },
          { toolCallId: 'safe', messages: [], context: undefined },
        ),
      ).rejects.toMatchObject({ output: { error: 'FILE_NOT_FOUND' } });

      const mcpInternal = await client.callTool({
        name: 'internal_upload',
        arguments: { path: 'file.bin' },
      });
      expect(resultText(mcpInternal)).toContain('"error": "INTERNAL_SERVER_ERROR"');
      expect(resultText(mcpInternal)).not.toContain('/srv/private');
      expect(log).not.toHaveBeenCalled();
      expect(observed.at(-1)).toBe(internalCause);
    } finally {
      await client.close();
      log.mockRestore();
    }
  });

  test('raw managed adapters expose safe codes and scrub unknown causes', async () => {
    const safeServer = new McpServer({ name: 'raw-managed-safe', version: '1' });
    const fetchSpy = spyOn(pinnedHttp, 'requestPinned').mockImplementation(
      async () =>
        new Response(new Uint8Array([1]), {
          headers: { 'content-type': 'application/octet-stream' },
        }),
    );
    mountDownload(safeServer, {
      name: 'raw_download',
      description: 'Raw managed download',
      inputSchema: { url: z.url() },
      resolveUrl: ({ url }) => (typeof url === 'string' ? url : null),
      files: rejectingFiles(
        new ManagedFileError('FILE_EXISTS', 'already exists at /srv/private/file.bin'),
      ),
      allowPrivateHosts: true,
    });
    const safeClient = await connect(safeServer);
    try {
      const result = await safeClient.callTool({
        name: 'raw_download',
        arguments: { url: 'https://127.0.0.1/file.bin' },
      });
      expect(resultText(result)).toContain('Download failed [FILE_EXISTS]');
      expect(resultText(result)).not.toContain('/srv/private');
    } finally {
      await safeClient.close();
      fetchSpy.mockRestore();
    }

    const internalServer = new McpServer({ name: 'raw-managed-internal', version: '1' });
    mountUpload(internalServer, {
      name: 'raw_upload',
      description: 'Raw managed upload',
      files: rejectingFiles(
        new ManagedFileError('FILE_IO_ERROR', 'EIO /srv/private/file.bin'),
      ),
      upload: async () => ({ ok: true }),
    });
    const log = spyOn(console, 'error').mockImplementation(() => undefined);
    const internalClient = await connect(internalServer);
    try {
      const result = await internalClient.callTool({
        name: 'raw_upload',
        arguments: { path: 'file.bin' },
      });
      expect(resultText(result)).toContain(
        'Upload failed [INTERNAL_SERVER_ERROR]: Internal server error',
      );
      expect(resultText(result)).not.toContain('/srv/private');
      expect(log).toHaveBeenCalled();
    } finally {
      await internalClient.close();
      log.mockRestore();
    }
  });
});
