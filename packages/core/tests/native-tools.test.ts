/**
 * The generic native MCP tools — `mountWait`, `mountDownload`, `mountUpload`
 * (ADR 0019) — and the shared `textResult` envelope. Each tool is exercised
 * through a real in-memory `McpServer` ↔ `Client` round-trip so the asserted
 * `content` / `isError` shape is exactly what an MCP client receives. Locks in
 * the stable error framing/codes and caller-safe scrubbing owned by the native
 * boundary rather than leaning on the SDK's catch.
 */

import { describe, expect, spyOn, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { createManagedFileBoundary } from '../src/files/boundary';
import * as pinnedHttp from '../src/internal/pinned-http';
import { isRecord } from '../src/internal/typed';
import { mountWait } from '../src/tools/operations/mount-wait';
import { mountDownload } from '../src/tools/transfer/mount-download';
import { mountUpload } from '../src/tools/transfer/mount-upload';
import { textResult } from '../src/tools/transfer/native-result';

/** Spin up an in-memory MCP server with a single mounted tool, return a client. */
async function connectWith(mount: (server: McpServer) => void): Promise<Client> {
  const server = new McpServer({ name: 't', version: '1' });
  mount(server);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'c', version: '1' });
  await Promise.all([server.connect(st), client.connect(ct)]);
  return client;
}

/** First text block of a tool result — loose-read so no SDK types are cast. */
function firstText(result: unknown): string {
  if (!isRecord(result) || !Array.isArray(result.content)) return '';
  const block = result.content[0];
  return isRecord(block) && typeof block.text === 'string' ? block.text : '';
}

function isErr(result: unknown): boolean {
  return isRecord(result) && result.isError === true;
}

describe('textResult — envelope shape', () => {
  test('success carries no isError key', () => {
    const result = textResult('hi');
    expect(result).toEqual({ content: [{ type: 'text', text: 'hi' }] });
    expect('isError' in result).toBe(false);
  });

  test('error flags isError: true', () => {
    const result = textResult('boom', true);
    expect(result.isError).toBe(true);
    expect(result.content[0]).toEqual({ type: 'text', text: 'boom' });
  });
});

describe('mountWait', () => {
  test('returns the terminal state when done', async () => {
    const client = await connectWith((s) =>
      mountWait(s, {
        description: 'wait for a job',
        inputSchema: { id: z.string() },
        poll: async () => ({ status: 'COMPLETED' }),
        done: (st) => isRecord(st) && st.status === 'COMPLETED',
        backoff: [0],
      }),
    );
    const result = await client.callTool({ name: 'wait', arguments: { id: 'x' } });
    expect(isErr(result)).toBe(false);
    expect(firstText(result)).toContain('COMPLETED');
    await client.close();
  });

  test('reports each poll to a host that asked for progress', async () => {
    // This tool IS the silence the progress channel was added for: the work
    // outlives the call and a text host sees nothing until it ends. The loop
    // already polls and already knows what it last saw, so relaying that is
    // reporting a fact rather than guessing a stage.
    //
    // Asserted on the wire rather than through the client's progress plumbing:
    // this client only registers a progress handler for a token it minted
    // itself, and what matters here is what the SERVER sends for the token a
    // host actually put in `_meta`.
    let polls = 0;
    const server = new McpServer({ name: 't', version: '1' });
    mountWait(server, {
      description: 'wait',
      inputSchema: { id: z.string() },
      poll: async () => {
        polls += 1;
        return polls < 3
          ? { phase: 'running', progress: polls * 10 }
          : { phase: 'succeeded', progress: 100 };
      },
      done: (st) => isRecord(st) && st.phase === 'succeeded',
      backoff: [0],
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const sent: Array<Record<string, unknown>> = [];
    const send = st.send.bind(st);
    st.send = async (message, options) => {
      const frame: unknown = message;
      if (isRecord(frame) && frame.method === 'notifications/progress') {
        sent.push(isRecord(frame.params) ? frame.params : {});
      }
      return send(message, options);
    };
    const client = new Client({ name: 'c', version: '1' });
    await Promise.all([server.connect(st), client.connect(ct)]);
    await client.callTool({
      name: 'wait',
      arguments: { id: 'x' },
      _meta: { progressToken: 'tok-1' },
    });

    expect(sent.length).toBeGreaterThan(0);
    expect(sent[0]?.progressToken).toBe('tok-1');
    // The snapshot's own number when it has one — a measured value beats the
    // ordinal of a poll — and the phase it declared.
    expect(sent[0]?.progress).toBe(10);
    expect(String(sent[0]?.message)).toContain('running');
    await client.close();
  });

  test('a host that asked for no progress is not sent any', async () => {
    let polls = 0;
    const server = new McpServer({ name: 't', version: '1' });
    mountWait(server, {
      description: 'wait',
      inputSchema: { id: z.string() },
      poll: async () => {
        polls += 1;
        return polls < 2 ? { phase: 'running' } : { phase: 'succeeded' };
      },
      done: (st) => isRecord(st) && st.phase === 'succeeded',
      backoff: [0],
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const sent: unknown[] = [];
    const send = st.send.bind(st);
    st.send = async (message, options) => {
      const frame: unknown = message;
      if (isRecord(frame) && frame.method === 'notifications/progress') sent.push(frame);
      return send(message, options);
    };
    const client = new Client({ name: 'c', version: '1' });
    await Promise.all([server.connect(st), client.connect(ct)]);
    const result = await client.callTool({ name: 'wait', arguments: { id: 'x' } });
    expect(isErr(result)).toBe(false);
    // It polled more than once, so there was something to report — and nothing
    // was sent, because nobody asked.
    expect(polls).toBeGreaterThan(1);
    expect(sent).toEqual([]);
    await client.close();
  });

  test('a rejecting poll is framed "Wait failed:", not a raw throw', async () => {
    const client = await connectWith((s) =>
      mountWait(s, {
        description: 'wait',
        inputSchema: { id: z.string() },
        poll: async () => {
          throw new Error('poll exploded');
        },
        done: () => true,
        backoff: [0],
      }),
    );
    const result = await client.callTool({ name: 'wait', arguments: { id: 'x' } });
    expect(isErr(result)).toBe(true);
    expect(firstText(result)).toContain('Wait failed: poll exploded');
    await client.close();
  });
});

describe('mountUpload', () => {
  test('uploads a path and returns the result', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sk-upload-'));
    await writeFile(join(root, 'pic.png'), 'image');
    const files = await createManagedFileBoundary({ root });
    const client = await connectWith((s) =>
      mountUpload(s, {
        description: 'upload',
        files,
        upload: async (source) => ({ url: source.ref.path }),
      }),
    );
    const result = await client.callTool({
      name: 'upload',
      arguments: { path: 'pic.png' },
    });
    expect(isErr(result)).toBe(false);
    expect(firstText(result)).toContain('pic.png');
    await client.close();
    await rm(root, { recursive: true, force: true });
  });

  test('an empty path is rejected', async () => {
    const files = await createManagedFileBoundary({ root: tmpdir() });
    const client = await connectWith((s) =>
      mountUpload(s, { description: 'upload', files, upload: async () => ({}) }),
    );
    const result = await client.callTool({ name: 'upload', arguments: { path: '' } });
    expect(isErr(result)).toBe(true);
    await client.close();
  });

  test('an unexpected upload failure is logged and scrubbed', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sk-upload-'));
    await writeFile(join(root, 'f'), 'file');
    const files = await createManagedFileBoundary({ root });
    const client = await connectWith((s) =>
      mountUpload(s, {
        description: 'upload',
        files,
        upload: async () => {
          throw new Error('disk full');
        },
      }),
    );
    const log = spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const result = await client.callTool({ name: 'upload', arguments: { path: 'f' } });
      expect(isErr(result)).toBe(true);
      expect(firstText(result)).toBe(
        'Upload failed [INTERNAL_SERVER_ERROR]: Internal server error',
      );
      expect(firstText(result)).not.toContain('disk full');
      expect(log).toHaveBeenCalled();
    } finally {
      log.mockRestore();
      await client.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('mountDownload', () => {
  test('a null resolveUrl reports nothing to download', async () => {
    const files = await createManagedFileBoundary({ root: tmpdir() });
    const client = await connectWith((s) =>
      mountDownload(s, {
        description: 'download',
        inputSchema: { id: z.string().optional() },
        resolveUrl: () => null,
        files,
      }),
    );
    const result = await client.callTool({ name: 'download', arguments: {} });
    expect(isErr(result)).toBe(true);
    expect(firstText(result)).toContain('Nothing to download.');
    await client.close();
  });

  test('an unexpected URL resolution failure is logged and scrubbed', async () => {
    const files = await createManagedFileBoundary({ root: tmpdir() });
    const client = await connectWith((s) =>
      mountDownload(s, {
        description: 'download',
        inputSchema: { id: z.string().optional() },
        resolveUrl: () => {
          throw new Error('no such generation');
        },
        files,
      }),
    );
    const log = spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const result = await client.callTool({ name: 'download', arguments: {} });
      expect(isErr(result)).toBe(true);
      expect(firstText(result)).toBe(
        'Download failed [INTERNAL_SERVER_ERROR]: Internal server error',
      );
      expect(firstText(result)).not.toContain('no such generation');
      expect(log).toHaveBeenCalled();
    } finally {
      log.mockRestore();
      await client.close();
    }
  });

  test('an HTTP failure keeps the raw mount error prefix exactly once', async () => {
    const files = await createManagedFileBoundary({ root: tmpdir() });
    const spy = spyOn(pinnedHttp, 'requestPinned').mockResolvedValue(
      new Response('unavailable', { status: 503 }),
    );
    try {
      const client = await connectWith((s) =>
        mountDownload(s, {
          description: 'download',
          inputSchema: { url: z.string() },
          resolveUrl: (args) => (typeof args.url === 'string' ? args.url : null),
          files,
        }),
      );
      const result = await client.callTool({
        name: 'download',
        arguments: { url: 'https://93.184.216.34/file.bin' },
      });
      expect(isErr(result)).toBe(true);
      expect(firstText(result)).toBe('Download failed [DOWNLOAD_HTTP_ERROR]: HTTP 503');
      await client.close();
    } finally {
      spy.mockRestore();
    }
  });

  test('writes a fetched URL to disk with a content-type extension', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sk-dl-'));
    const files = await createManagedFileBoundary({ root: dir });
    const spy = spyOn(pinnedHttp, 'requestPinned').mockResolvedValue(
      new Response(new Uint8Array([1, 2, 3]), {
        headers: { 'content-type': 'image/png' },
      }),
    );
    try {
      const client = await connectWith((s) =>
        mountDownload(s, {
          description: 'download',
          inputSchema: { url: z.string() },
          resolveUrl: (args) => (typeof args.url === 'string' ? args.url : null),
          files,
        }),
      );
      const result = await client.callTool({
        name: 'download',
        // A public IP literal — the SSRF guard skips DNS for it, so the stubbed
        // fetch is reached without a real lookup of a fake hostname.
        arguments: { url: 'https://93.184.216.34/img.png' },
      });
      expect(isErr(result)).toBe(false);
      const parsed: unknown = JSON.parse(firstText(result));
      expect(isRecord(parsed)).toBe(true);
      if (isRecord(parsed)) {
        expect(parsed.mediaType).toBe('image/png');
        expect(parsed.size).toBe(3);
        expect(parsed.path).toBe('img.png');
      }
      await client.close();
    } finally {
      spy.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('a boundary may bind a relative root once', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sk-dl-rel-'));
    const relativeDir = relative(process.cwd(), dir);
    const files = await createManagedFileBoundary({ root: relativeDir });
    const spy = spyOn(pinnedHttp, 'requestPinned').mockResolvedValue(
      new Response(new Uint8Array([1, 2, 3]), {
        headers: { 'content-type': 'image/png' },
      }),
    );
    try {
      const client = await connectWith((s) =>
        mountDownload(s, {
          description: 'download',
          inputSchema: { url: z.string() },
          resolveUrl: (args) => (typeof args.url === 'string' ? args.url : null),
          files,
        }),
      );
      const result = await client.callTool({
        name: 'download',
        arguments: { url: 'https://93.184.216.34/img.png' },
      });
      expect(isErr(result)).toBe(false);
      await client.close();
    } finally {
      spy.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
