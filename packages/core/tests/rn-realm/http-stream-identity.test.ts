/**
 * `stitchkit/http` carries what a native client of a contract needs beside `createClient`:
 * `readContractIdentity` to compare both sides' fingerprints, and the stream line errors a
 * contract stream rejects with. A client package that took them from the root entry pulled
 * the root default peer loader — a computed `import()` the Hermes compiler refuses — into
 * every phone bundle. The source graph, the retained browser bundle and a run in the
 * React Native 0.88 realm each prove one part of the subpath staying free of it.
 */
import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { z } from 'zod';
import { defineContract } from '../../src/entrypoints/contract';
import {
  ApiError,
  type ContractIdentity,
  createClient,
  readContractIdentity,
  StreamLineLimitError,
  StreamTruncatedLineError,
} from '../../src/entrypoints/http';
import * as root from '../../src/entrypoints/index';
import { bundleBrowserIife, CORE_SRC, createRnRealm, ZOD_ENTRY } from './rn-realm';
import { computedImports, DEFAULT_PEER, ROOT_ENTRY, sourceGraph } from './source-graph';

const HTTP_ENTRY = join(CORE_SRC, 'entrypoints/http.ts');
const CONTRACT_ENTRY = join(CORE_SRC, 'entrypoints/contract.ts');

const httpBundlePromise = bundleBrowserIife(`
  import * as http from ${JSON.stringify(HTTP_ENTRY)};
  import * as contract from ${JSON.stringify(CONTRACT_ENTRY)};
  import { z } from ${JSON.stringify(ZOD_ENTRY)};
  // Metro keeps a barrel's exports: retain the whole HTTP surface.
  globalThis.__skHttpIdentity = { http, contract, z };
`);

const feed = defineContract(
  { prefix: 'feed' },
  {
    lines: {
      method: 'GET',
      path: '/lines',
      desc: 'Read bounded lines',
      stream: {
        item: z.object({ text: z.string() }),
        maxFrameBytes: 64,
        finalLine: 'require-newline',
      },
    },
  },
);

function rawFeed(body: string) {
  return createClient(feed, {
    baseUrl: 'http://feed.invalid',
    fetch: async () =>
      new Response(body, {
        status: 200,
        headers: { 'content-type': 'application/x-ndjson' },
      }),
  });
}

async function drain(stream: AsyncIterable<unknown>): Promise<unknown> {
  try {
    for await (const _ of stream);
    return undefined;
  } catch (error) {
    return error;
  }
}

describe('stitchkit/http exports contract identity and stream line errors', () => {
  test('the subpath re-exports the one owner of each name the root entry exports', () => {
    expect(readContractIdentity).toBe(root.readContractIdentity);
    expect(StreamLineLimitError).toBe(root.StreamLineLimitError);
    expect(StreamTruncatedLineError).toBe(root.StreamTruncatedLineError);
    expect(ApiError).toBe(root.ApiError);
  });

  test('a contract stream from the subpath client rejects with the subpath error classes', async () => {
    const oversized = await drain(await rawFeed(`${'x'.repeat(200)}\n`).lines());
    expect(oversized).toBeInstanceOf(StreamLineLimitError);
    const truncated = await drain(await rawFeed('{"type":"item"').lines());
    expect(truncated).toBeInstanceOf(StreamTruncatedLineError);
  });

  test('readContractIdentity from the subpath reads the server side or its absence', async () => {
    const answered: ContractIdentity = await readContractIdentity(feed, {
      baseUrl: 'http://feed.invalid',
      fetch: async () =>
        Response.json({ fingerprint: 'f', operations: { 'feed.lines': 'l' } }),
    });
    expect(answered.server).toEqual({
      fingerprint: 'f',
      operations: { 'feed.lines': 'l' },
    });
    expect(answered.client.operations).toHaveProperty(['feed.lines']);
    const absent = await readContractIdentity(feed, {
      baseUrl: 'http://feed.invalid',
      fetch: async () => Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 }),
    });
    expect(absent.server).toBeUndefined();
  });

  test('the source graph reaches the identity and line owners and neither the root nor its peer', () => {
    const graph = sourceGraph(HTTP_ENTRY);
    expect(graph.has('browser/contract-identity.ts')).toBe(true);
    expect(graph.has('internal/bounded-lines.ts')).toBe(true);
    expect(graph.has('entrypoints/index.ts')).toBe(false);
    expect(graph.has(DEFAULT_PEER)).toBe(false);
    // Control: the walker does see the default peer where it lives.
    expect(sourceGraph(ROOT_ENTRY).has(DEFAULT_PEER)).toBe(true);
  });

  test('the retained browser bundle holds the new names and no computed import', async () => {
    const bundle = await httpBundlePromise;
    expect(bundle).toContain('function readContractIdentity');
    expect(bundle).toContain('class StreamLineLimitError');
    expect(bundle).toContain('class StreamTruncatedLineError');
    expect(bundle).not.toMatch(/SOCKET_IO_CLIENT|webpackIgnore/);
    expect(computedImports(bundle)).toEqual([]);
  });

  test('readContractIdentity and the line errors run in the RN 0.88 realm', async () => {
    const realm = createRnRealm({ withTextEncoding: true });
    realm.evaluate(await httpBundlePromise, 'stitchkit-http-identity.iife.js');
    const result = await realm.evaluate<
      Promise<{
        same: boolean;
        absent: boolean;
        limitName: string;
        truncatedName: string;
      }>
    >(`(async () => {
      const { http, contract, z } = globalThis.__skHttpIdentity;
      const c = contract.defineContract(
        { prefix: 'native' },
        { ping: { method: 'GET', path: '/ping', desc: 'Ping', output: z.object({ ok: z.boolean() }) } },
      );
      const own = contract.contractFingerprint(c);
      const reply = (body, status) =>
        async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
      const answered = await http.readContractIdentity(c, { baseUrl: 'http://bridge.invalid', fetch: reply(own, 200) });
      const absent = await http.readContractIdentity(c, {
        baseUrl: 'http://bridge.invalid',
        fetch: reply({ error: { code: 'NOT_FOUND', message: 'Not found' } }, 404),
      });
      return {
        same: answered.server.fingerprint === answered.client.fingerprint,
        absent: absent.server === undefined,
        limitName: new http.StreamLineLimitError(8, 9).name,
        truncatedName: new http.StreamTruncatedLineError(3).name,
      };
    })()`);
    expect(realm.errors).toEqual([]);
    expect(result).toEqual({
      same: true,
      absent: true,
      limitName: 'StreamLineLimitError',
      truncatedName: 'StreamTruncatedLineError',
    });
  });
});
