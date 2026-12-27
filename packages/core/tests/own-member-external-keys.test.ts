/**
 * A key that came from outside — a provider's usage field, an application's
 * opaque JSON, a transcript line, a signed `initData` pair, a watched value, an
 * OpenAPI parameter name — is data. Named `__proto__` it stays an own member
 * instead of rewiring a prototype, and a name an object only inherits
 * (`toString`, `constructor`) is not read as a value someone gave.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { parseReplayTranscript } from '../src/agent-executor/testing/replay-transcript';
import {
  invocationHash,
  invocationJson,
} from '../src/agent-runtime/loop/invocation-payload';
import type { BranchIdentities } from '../src/agent-runtime/stores/branch-identities';
import { branchOpaqueJson } from '../src/agent-runtime/stores/branch-messages';
import type { AgentModelRequest } from '../src/entrypoints/agent-runtime';
import { anthropicProvider } from '../src/entrypoints/agent-runtime/anthropic';
import {
  defineOpenApiConnection,
  mountConnections,
} from '../src/entrypoints/tools/connections';
import { applyWatchDelta, watchDiff } from '../src/live/watch-delta';
import { verifyTelegramInitData } from '../src/telegram/init-data';
import type { RuntimeToolDefinition } from '../src/tools/runtime-tool';

const withProto = (
  rest: Record<string, unknown>,
  proto: unknown,
): Record<string, unknown> =>
  JSON.parse(JSON.stringify({ ...rest, PROTO: proto }).replace('"PROTO"', '"__proto__"'));

describe('a watched value', () => {
  test('a difference keeps a field named __proto__', () => {
    const next = withProto({ a: 1 }, { x: 1 });
    const delta = watchDiff({ a: 1 }, next);
    expect(JSON.stringify(delta)).toBe(
      '{"t":"obj","set":{"__proto__":{"t":"set","v":{"x":1}}}}',
    );
    const applied = applyWatchDelta({ a: 1 }, delta ?? { t: 'set', v: null });
    expect(Object.keys(Object(applied))).toEqual(['a', '__proto__']);
    expect(Object.getPrototypeOf(applied)).toBe(Object.prototype);
  });
});

describe('a recorded model invocation', () => {
  test('keeps a field named __proto__, so two different payloads hash apart', () => {
    const first = JSON.parse('{"tools":{"__proto__":{"x":1}}}');
    const second = JSON.parse('{"tools":{"__proto__":{"x":2}}}');
    expect(JSON.stringify(invocationJson(first))).toBe('{"tools":{"__proto__":{"x":1}}}');
    expect(invocationHash(first)).not.toBe(invocationHash(second));
  });
});

describe('a replay transcript', () => {
  test('a __proto__ line means the same with and without a workspace', () => {
    const line = JSON.stringify(
      withProto({}, { kind: 'emit', block: 'text', text: 'x', itemId: 'm' }),
    );
    expect(() => parseReplayTranscript(line)).toThrow();
    expect(() => parseReplayTranscript(line, { workspace: '/w' })).toThrow();
  });
});

describe('branched application JSON', () => {
  test('keeps a field named __proto__ and inherits nothing from it', () => {
    const ids: BranchIdentities = Object.create(null);
    // Stored application JSON, read back with `JSON.parse`: the key is an own member there.
    const out = branchOpaqueJson(ids, JSON.parse('{"y":2,"__proto__":{"x":1}}'));
    expect(Object.keys(Object(out))).toEqual(['y', '__proto__']);
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
  });
});

describe('signed Telegram initData', () => {
  const token = '123456:ABCDEF';
  const encoder = new TextEncoder();
  const hmac = async (key: Uint8Array<ArrayBuffer>, data: string) => {
    const cryptoKey = await crypto.subtle.importKey(
      'raw',
      key,
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    return new Uint8Array(
      await crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(data)),
    );
  };

  test('an unsigned __proto__ pair fails the signature like any other unsigned pair', async () => {
    const pairs: Array<[string, string]> = [
      ['auth_date', String(Math.floor(Date.now() / 1000))],
      ['query_id', 'q1'],
    ];
    const check = pairs
      .map(([key, value]) => `${key}=${value}`)
      .sort()
      .join('\n');
    const secret = await hmac(encoder.encode('WebAppData'), token);
    const hash = Buffer.from(await hmac(secret, check)).toString('hex');
    const initData = new URLSearchParams([...pairs, ['hash', hash]]).toString();
    expect((await verifyTelegramInitData({ botToken: token, initData })).valid).toBe(
      true,
    );
    for (const extra of ['extra=unsigned', '__proto__=unsigned']) {
      expect(
        await verifyTelegramInitData({
          botToken: token,
          initData: `${initData}&${extra}`,
        }),
      ).toEqual({ valid: false, reason: 'signature-mismatch' });
    }
  });
});

describe('Anthropic streamed usage', () => {
  test('a usage field named __proto__ supplies no token count', async () => {
    const body = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"m","model":"c","usage":{"__proto__":{"input_tokens":777},"output_tokens":1}}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('');
    const driver = anthropicProvider({
      apiKey: 'k',
      fetch: async () =>
        new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
    }).create('c');
    const request: AgentModelRequest = {
      instructions: [],
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      settings: { maxOutputTokens: 10 },
      correlation: { conversationId: 'c', attemptId: 'a', step: 1 },
    };
    const stream = await driver.stream(request, new AbortController().signal);
    let inputTokens: unknown;
    for await (const part of stream.parts) {
      if (part.type === 'finish') inputTokens = part.usage.inputTokens;
    }
    expect(inputTokens).toEqual({ provenance: 'unavailable' });
  });
});

describe('an OpenAPI operation', () => {
  const stops: Array<() => void> = [];
  afterEach(() => {
    for (const stop of stops.splice(0)) stop();
  });

  async function mount() {
    const urls: URL[] = [];
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (request) => {
        urls.push(new URL(request.url));
        return Response.json({ ok: true });
      },
    });
    stops.push(() => server.stop(true));
    const spec = {
      openapi: '3.1.0',
      info: { title: 'T', version: '1' },
      servers: [{ url: `http://127.0.0.1:${server.port}` }],
      paths: {
        '/things': {
          get: {
            operationId: 'list',
            parameters: [
              { name: '__proto__', in: 'query', schema: { type: 'string' } },
              { name: 'constructor', in: 'query', schema: { type: 'string' } },
              { name: 'toString', in: 'header', schema: { type: 'string' } },
            ],
            responses: {},
          },
        },
      },
    };
    const {
      tools: [tool],
    } = await mountConnections([defineOpenApiConnection({ name: 'api', spec })]);
    if (!tool) throw new Error('no tool');
    return { tool, urls };
  }

  const call = (tool: RuntimeToolDefinition, input: Record<string, unknown>) =>
    tool.handler({
      input,
      params: undefined,
      source: 'agent',
    });

  test('a parameter named __proto__ is a property of the input schema', async () => {
    const { tool } = await mount();
    const schema = z.toJSONSchema(tool.input);
    expect(Object.keys(schema.properties ?? {})).toEqual([
      '__proto__',
      'constructor',
      'toString',
    ]);
  });

  test('a parameter the caller did not give is not read from the prototype', async () => {
    const { tool, urls } = await mount();
    await call(tool, {});
    expect(urls[0]?.search).toBe('');
  });
});
