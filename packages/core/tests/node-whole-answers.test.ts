/** `serveNode` sends a JSON answer whole, with its length, and leaves every other body a stream. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { defineContract } from '../src/entrypoints/contract';
import { type NodeServerHandle, serveNode } from '../src/entrypoints/node';
import { implement } from '../src/entrypoints/server';

const contract = defineContract(
  { prefix: '/whole' },
  {
    word: { method: 'GET', path: '/word', desc: 'One word', output: z.string() },
    count: {
      method: 'GET',
      path: '/count',
      desc: 'Two numbers, one after the other',
      stream: { item: z.number() },
    },
  },
);

describe('serveNode', () => {
  let directory = '';
  let server: NodeServerHandle;
  const socket = () => join(directory, 's.sock');
  beforeAll(async () => {
    directory = mkdtempSync(join(tmpdir(), 'sk-whole-'));
    server = await serveNode({
      unix: { path: socket(), mode: 0o600 },
      services: [
        implement(contract, {
          word: () => 'größer',
          async *count() {
            yield 1;
            await Bun.sleep(5);
            yield 2;
          },
        }),
      ],
      wrapFetch: (next) => async (request) => {
        const response = await next(request);
        response.headers.append('set-cookie', 'a=1');
        response.headers.append('set-cookie', 'b=2');
        // A layer that makes a response of its own is sent as it made it.
        return request.headers.has('x-own')
          ? new Response(response.body, { headers: { 'x-own': 'yes' } })
          : response;
      },
    });
  });
  afterAll(async () => {
    await server.shutdown();
    rmSync(directory, { recursive: true, force: true });
  });

  /** The bytes of the answer, because a client hides how they were framed. */
  async function raw(path: string, method = 'GET', header = ''): Promise<string> {
    const connection = connect(socket());
    const ended = Promise.withResolvers<void>();
    let text = '';
    connection.on('data', (bytes) => {
      text += bytes.toString();
    });
    connection.on('close', () => ended.resolve());
    connection.on('error', ended.reject);
    connection.write(
      `${method} ${path} HTTP/1.1\r\nhost: x\r\nconnection: close\r\n${header}\r\n`,
    );
    await ended.promise;
    return text;
  }

  test('sends a JSON answer with its length in bytes and every header', async () => {
    const text = await raw('/whole/word');
    const body = JSON.stringify('größer');
    expect(text.toLowerCase()).toContain(
      `content-length: ${Buffer.byteLength(body)}\r\n`,
    );
    expect(text.toLowerCase()).not.toContain('transfer-encoding');
    expect(text.match(/set-cookie: \w=\d/gi)).toHaveLength(2);
    expect(text.endsWith(`\r\n\r\n${body}`)).toBe(true);
  });

  test('sends a refusal the same way and its status', async () => {
    const text = await raw('/whole/none');
    expect(text.startsWith('HTTP/1.1 404')).toBe(true);
    expect(text.toLowerCase()).toContain('content-length: ');
    expect(text).toContain('UNKNOWN_OPERATION');
  });

  test('leaves a stream and a response of somebody else in parts', async () => {
    const stream = await raw('/whole/count');
    expect(stream.toLowerCase()).toContain('transfer-encoding: chunked');
    const own = await raw('/whole/word', 'GET', 'x-own: 1\r\n');
    expect(own.toLowerCase()).toContain('transfer-encoding: chunked');
    expect(own).toContain('x-own: yes');
    expect(own).toContain('größer');
  });
});
