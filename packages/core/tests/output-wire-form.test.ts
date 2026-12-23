import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { validateDeclaredOutput, validateHandlerOutput } from '../src/contract/normalize';
import {
  type CliCommandDefinition,
  createCli,
  createCliInvoker,
  defineCliCommand,
} from '../src/entrypoints/cli';
import { defineContract, withToolView } from '../src/entrypoints/contract';
import { createHandler, implement } from '../src/entrypoints/server';
import {
  createToolInvoker,
  defineAgentTool,
  defineRuntimeTool,
  mountAgentTools,
} from '../src/entrypoints/tools';
import { createMcpHandler } from '../src/entrypoints/tools/mcp';
import { omitUndefinedProperties } from '../src/internal/json-stringify';
import {
  projectJsonSafe,
  stringifyJsonSafe,
} from '../src/tools/internal/json-projection';

const Out = z.object({ data: z.json() });

/** Test boundary: simulate a handler returning values outside `z.json()`'s static TS type. */
function uncheckedOut(value: unknown): z.output<typeof Out> {
  // @ts-expect-error not what the type asks for: the test hands over exactly this
  return value;
}

function mcpCallRequest(name: string, args: Record<string, unknown> = {}): Request {
  return new Request('http://127.0.0.1/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-11-25',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
}

async function parseMcpResult(response: Response): Promise<{
  content: Array<{ type: string; text?: string }>;
  structuredContent?: unknown;
  isError?: boolean;
}> {
  const raw = await response.text();
  const dataLine = raw
    .split('\n')
    .find((line) => line.startsWith('data: '))
    ?.slice('data: '.length);
  const envelope = z
    .object({
      result: z.object({
        content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
        structuredContent: z.unknown().optional(),
        isError: z.boolean().optional(),
      }),
    })
    .parse(JSON.parse(dataLine ?? raw));
  return envelope.result;
}

async function runCliTerminal(
  services: ReturnType<typeof implement>[],
  argv: string[],
  commands?: readonly CliCommandDefinition[],
): Promise<{ code: number; out: string; err: string }> {
  let out = '';
  let err = '';
  let code = -1;
  await createCli({
    access: { open: 'local-operator' },
    name: 'wire-test',
    version: '1.0.0',
    services,
    ...(commands && { commands }),
    argv,
    stdin: async () => null,
    stdout: (text) => {
      out += text;
    },
    stderr: (text) => {
      err += text;
    },
    exit: (value) => {
      code = value;
    },
  });
  return { code, out, err };
}

function wireService(produce: () => unknown) {
  const contract = defineContract(
    { prefix: 'repro', scope: 'public' },
    {
      read: {
        method: 'POST',
        path: '/read',
        desc: 'Return JSON payload',
        input: z.object({}),
        output: Out,
        expose: ['HTTP', 'AGENT', 'MCP', 'CLI'],
      },
    },
  );
  return implement(contract, { read: () => uncheckedOut(produce()) });
}

describe('declared output validation reads the JSON wire form across every surface', () => {
  test('omits undefined plain-object keys inside z.json() uniformly on HTTP, MCP, AGENT, and CLI', async () => {
    const service = wireService(() => ({
      data: {
        kept: 1,
        dropped: undefined,
        nested: [
          { ok: true, skip: undefined },
          { deep: { label: 'x', absent: undefined } },
        ],
      },
    }));
    const expected = {
      data: {
        kept: 1,
        nested: [{ ok: true }, { deep: { label: 'x' } }],
      },
    };

    // HTTP
    const http = createHandler({ groups: [{ pathPrefix: '/api', services: [service] }] });
    const httpRes = await http(
      new Request('http://127.0.0.1/api/repro/read', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      }),
    );
    expect(httpRes.status).toBe(200);
    expect(await httpRes.text()).toBe(JSON.stringify(expected));

    // AGENT — createToolInvoker
    const invoker = createToolInvoker([service], {
      transport: 'AGENT',
      toolSurface: true,
      access: { open: 'public' },
    });
    const agentResult = await invoker.invoke('read_repro', {});
    expect(agentResult).toEqual({ ok: true, data: expected });
    if (agentResult.ok) {
      const payload = z
        .object({ data: z.record(z.string(), z.unknown()) })
        .parse(agentResult.data);
      expect('dropped' in payload.data).toBe(false);
    }

    // AGENT — mountAgentTools
    const agentTools = mountAgentTools([service], { access: { open: 'public' } });
    const mounted = await agentTools.read_repro?.execute?.(
      {},
      { toolCallId: 'c1', messages: [] },
    );
    expect(mounted).toEqual(expected);
    const mountedData = z
      .object({ data: z.record(z.string(), z.unknown()) })
      .parse(mounted);
    expect('dropped' in mountedData.data).toBe(false);

    // MCP — createMcpHandler (exercises validateDeclaredOutput, formatMcpResult, and mcpOutputSchema)
    const mcp = createMcpHandler({
      access: { open: 'local-operator' },
      serverInfo: { name: 'wire-test', version: '1' },
      auth: () => ({}),
      services: [service],
    });
    try {
      const mcpResult = await parseMcpResult(
        await mcp.fetch(mcpCallRequest('read_repro')),
      );
      expect(mcpResult.isError).toBeUndefined();
      expect(mcpResult.structuredContent).toEqual(expected);
      expect(JSON.parse(mcpResult.content[0]?.text ?? 'null')).toEqual(expected);
      const structured = z
        .object({ data: z.record(z.string(), z.unknown()) })
        .parse(mcpResult.structuredContent);
      expect('dropped' in structured.data).toBe(false);
    } finally {
      await mcp.close();
    }

    // CLI — terminal & in-process invoker
    const cliTerm = await runCliTerminal([service], ['read_repro', '--json']);
    expect(cliTerm.code).toBe(0);
    expect(cliTerm.err).toBe('');
    expect(cliTerm.out).toBe(`${JSON.stringify(expected)}\n`);

    const cliInvoker = await createCliInvoker({
      access: { open: 'local-operator' },
      name: 'wire-test',
      services: [service],
    });
    const cliResult = await cliInvoker.invoke('read_repro', {});
    expect(cliResult).toEqual({ ok: true, exitCode: 0, data: expected });
    const cliData = z
      .object({ data: z.record(z.string(), z.unknown()) })
      .parse(cliResult.data);
    expect('dropped' in cliData.data).toBe(false);

    // Native CLI command
    const nativeCmd = defineCliCommand({
      name: 'native_read',
      description: 'Native wire test',
      input: z.object({}),
      output: Out,
      handler: () => uncheckedOut({ data: { kept: 1, dropped: undefined } }),
    });
    const nativeOut = await runCliTerminal([], ['native_read', '--json'], [nativeCmd]);
    expect(nativeOut.code).toBe(0);
    expect(nativeOut.out).toBe('{"data":{"kept":1}}\n');
  });

  test('applies the same wire form to toolView, contract streams, defineAgentTool, and runtime presenters', async () => {
    const Full = z.object({ raw: z.string() });
    const contract = defineContract(
      { prefix: 'sibling', scope: 'public' },
      {
        viewed: withToolView(
          {
            method: 'GET',
            path: '/viewed',
            desc: 'Projected tool view returning z.json()',
            output: Full,
            expose: ['HTTP', 'AGENT'],
          },
          {
            output: Out,
            project: (full) =>
              uncheckedOut({ data: { raw: full.raw, dropped: undefined } }),
          },
        ),
        events: {
          method: 'GET',
          path: '/events',
          desc: 'Stream JSON items',
          expose: ['HTTP', 'CLI'],
          stream: { item: Out },
        },
      },
    );
    const service = implement(contract, {
      viewed: () => ({ raw: 'ok' }),
      events: () =>
        (async function* () {
          yield uncheckedOut({ data: { kept: 1, dropped: undefined } });
        })(),
    });

    // toolView
    const invoker = createToolInvoker([service], {
      transport: 'AGENT',
      toolSurface: true,
      access: { open: 'public' },
    });
    const viewed = await invoker.invoke('viewed_sibling', {});
    expect(viewed).toEqual({ ok: true, data: { data: { raw: 'ok' } } });

    // Contract stream — HTTP & CLI
    const http = createHandler({ services: [service] });
    const streamRes = await http(new Request('http://127.0.0.1/sibling/events'));
    expect(streamRes.status).toBe(200);
    const frames = (await streamRes.text())
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(frames).toEqual([
      { type: 'data', data: { data: { kept: 1 } } },
      { type: 'end' },
    ]);

    const cliStream = await runCliTerminal([service], ['events_sibling']);
    expect(cliStream.code).toBe(0);
    expect(cliStream.out.trim()).toBe('{"data":{"kept":1}}');

    // Standalone defineAgentTool (including post-parse .transform re-introducing undefined keys)
    const standalone = defineAgentTool({
      input: z.object({}),
      output: Out,
      execute: () => uncheckedOut({ data: { kept: 1, dropped: undefined } }),
    });
    expect(await standalone.execute?.({}, { toolCallId: 's1', messages: [] })).toEqual({
      data: { kept: 1 },
    });
    const transformedStandalone = defineAgentTool({
      input: z.object({}),
      output: z
        .object({ kept: z.number(), dropped: z.string().optional() })
        .transform((v) => ({ kept: v.kept, dropped: v.dropped })),
      execute: () => ({ kept: 1 }),
    });
    const standaloneTransformedResult = await transformedStandalone.execute?.(
      {},
      { toolCallId: 's2', messages: [] },
    );
    expect(Object(standaloneTransformedResult)).toEqual({ kept: 1 });
    expect('dropped' in Object(standaloneTransformedResult)).toBe(false);

    // Runtime tool with MCP & AGENT presenters
    const rt = defineRuntimeTool({
      name: 'wire_runtime',
      description: 'Runtime tool returning z.json()',
      identity: { serviceName: 'wire', action: 'run', method: 'POST' },
      input: z.object({}),
      output: Out,
      handler: () => uncheckedOut({ data: { kept: 1, dropped: undefined } }),
      present: {
        mcp: (data) => ({
          content: [{ type: 'text' as const, text: `MCP:${JSON.stringify(data)}` }],
        }),
        agent: (data) => ({
          type: 'text' as const,
          value: `AGENT:${JSON.stringify(data)}`,
        }),
      },
    });
    const mcp = createMcpHandler({
      access: { open: 'local-operator' },
      serverInfo: { name: 'rt-test', version: '1' },
      auth: () => ({}),
      services: [],
      runtimeTools: [rt],
    });
    try {
      const res = await parseMcpResult(await mcp.fetch(mcpCallRequest('wire_runtime')));
      expect(res.isError).toBeUndefined();
      expect(res.structuredContent).toEqual({ data: { kept: 1 } });
      expect(res.content[0]?.text).toBe('MCP:{"data":{"kept":1}}');
    } finally {
      await mcp.close();
    }
    const mountedRt = mountAgentTools({
      access: { open: 'local-operator' },
      runtimeTools: [rt],
    });
    // Exercise toModelOutput directly with a raw value carrying an undefined property (replay seam).
    const presented = await mountedRt.wire_runtime?.toModelOutput?.({
      toolCallId: 'r1',
      input: {},
      output: { data: { kept: 1, dropped: undefined } },
    });
    expect(presented).toEqual({ type: 'text', value: 'AGENT:{"data":{"kept":1}}' });
  });

  test('still refuses non-JSON values inside z.json() with their field path across HTTP, MCP, AGENT, and CLI', async () => {
    const cases: Array<{ name: string; value: () => unknown; expectedPath: string }> = [
      {
        name: 'function',
        value: () => ({ data: { fn: () => 1 } }),
        expectedPath: 'data.fn',
      },
      {
        name: 'NaN',
        value: () => ({ data: { bad: Number.NaN } }),
        expectedPath: 'data.bad',
      },
      {
        name: 'Infinity',
        value: () => ({ data: { bad: Number.POSITIVE_INFINITY } }),
        expectedPath: 'data.bad',
      },
      {
        name: 'Symbol',
        value: () => ({ data: { sym: Symbol('s') } }),
        expectedPath: 'data.sym',
      },
      { name: 'BigInt', value: () => ({ data: { big: 1n } }), expectedPath: 'data.big' },
      {
        name: 'array undefined',
        value: () => ({ data: [1, undefined, 2] }),
        expectedPath: 'data.1',
      },
      {
        name: 'Date',
        value: () => ({ data: { at: new Date(0) } }),
        expectedPath: 'data.at',
      },
      {
        name: 'custom toJSON object',
        value: () => ({
          data: {
            custom: {
              toJSON() {
                return { ok: 1 };
              },
            },
          },
        }),
        expectedPath: 'data.custom.toJSON',
      },
    ];

    for (const entry of cases) {
      const service = wireService(entry.value);
      const http = createHandler({ services: [service] });
      const httpRes = await http(
        new Request('http://127.0.0.1/repro/read', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        }),
      );
      expect(httpRes.status, `${entry.name} HTTP`).toBe(500);
      expect(await httpRes.text(), `${entry.name} HTTP path`).toContain(
        entry.expectedPath,
      );

      const invoker = createToolInvoker([service], {
        transport: 'AGENT',
        toolSurface: true,
        access: { open: 'public' },
      });
      const agentRes = await invoker.invoke('read_repro', {});
      expect(agentRes.ok, `${entry.name} AGENT`).toBe(false);
      if (!agentRes.ok) {
        expect(agentRes.code).toBe('INTERNAL_SERVER_ERROR');
        expect(JSON.stringify(agentRes.details)).toContain(entry.expectedPath);
      }

      const mcp = createMcpHandler({
        access: { open: 'local-operator' },
        serverInfo: { name: 'neg-test', version: '1' },
        auth: () => ({}),
        services: [service],
      });
      try {
        const mcpRes = await parseMcpResult(
          await mcp.fetch(mcpCallRequest('read_repro')),
        );
        expect(mcpRes.isError, `${entry.name} MCP`).toBe(true);
        expect(mcpRes.content[0]?.text ?? '', `${entry.name} MCP path`).toContain(
          entry.expectedPath,
        );
      } finally {
        await mcp.close();
      }

      const cliRes = await runCliTerminal([service], ['read_repro', '--json']);
      expect(cliRes.code, `${entry.name} CLI`).toBe(1);
      expect(cliRes.err, `${entry.name} CLI path`).toContain(entry.expectedPath);
    }

    // Stream and defineAgentTool reject non-JSON values too
    const badStreamContract = defineContract(
      { prefix: 'badstream', scope: 'public' },
      {
        events: {
          method: 'GET',
          path: '/events',
          desc: 'Invalid stream item',
          expose: ['HTTP'],
          stream: { item: Out },
        },
      },
    );
    const badStreamService = implement(badStreamContract, {
      events: () =>
        (async function* () {
          yield uncheckedOut({ data: { bad: Number.NaN } });
        })(),
    });
    const streamRes = await createHandler({ services: [badStreamService] })(
      new Request('http://127.0.0.1/badstream/events'),
    );
    expect(await streamRes.text()).toContain('STREAM_ITEM_INVALID');

    const badTool = defineAgentTool({
      input: z.object({}),
      output: Out,
      execute: () => uncheckedOut({ data: { fn: () => 1 } }),
    });
    expect(() => badTool.execute?.({}, { toolCallId: 'b1', messages: [] })).toThrow(
      'Tool output failed schema validation',
    );
  });
});

describe('schema variants, transforms, strip diagnostics and existing contracts stay intact', () => {
  test('strict, exactOptional, loose, record, and transform schemas follow the JSON wire form', async () => {
    const strictSchema = z.object({ a: z.string() }).strict();
    expect(validateDeclaredOutput(strictSchema, { a: 'ok', extra: undefined })).toEqual({
      ok: true,
      data: { a: 'ok' },
    });
    expect(validateDeclaredOutput(strictSchema, { a: 'ok', extra: 1 }).ok).toBe(false);
    expect(validateDeclaredOutput(strictSchema, { a: 'ok', extra: null }).ok).toBe(false);

    const exactOpt = z.object({ opt: z.string().exactOptional() });
    const exactRes = validateDeclaredOutput(exactOpt, { opt: undefined });
    expect(exactRes).toEqual({ ok: true, data: {} });
    expect(exactRes.ok && Object.keys(Object(exactRes.data))).toEqual([]);

    const loose = z.object({ a: z.string() }).loose();
    const looseRes = validateDeclaredOutput(loose, {
      a: 'ok',
      extra: 7,
      drop: undefined,
    });
    expect(looseRes).toEqual({ ok: true, data: { a: 'ok', extra: 7 } });
    expect(looseRes.ok && 'drop' in Object(looseRes.data)).toBe(false);

    const rec = z.record(z.string(), z.string());
    expect(validateDeclaredOutput(rec, { a: 'x', b: undefined })).toEqual({
      ok: true,
      data: { a: 'x' },
    });

    // Transform re-introducing an undefined key is normalized identically across HTTP and AGENT
    const transformed = z
      .object({ a: z.string(), opt: z.string().optional() })
      .transform((v) => ({ a: v.a, opt: v.opt }));
    const contract = defineContract(
      { prefix: 'xf', scope: 'public' },
      {
        get: {
          method: 'GET',
          path: '/',
          desc: 'Transform returning optional undefined',
          output: transformed,
          expose: ['HTTP', 'AGENT'],
        },
      },
    );
    const service = implement(contract, { get: () => ({ a: 'ok', opt: undefined }) });
    const httpRes = await createHandler({ services: [service] })(
      new Request('http://127.0.0.1/xf'),
    );
    expect(httpRes.status).toBe(200);
    expect(await httpRes.text()).toBe('{"a":"ok"}');

    const agentRes = await createToolInvoker([service], {
      transport: 'AGENT',
      access: { open: 'public' },
    }).invoke('get_xf', {});
    expect(agentRes).toEqual({ ok: true, data: { a: 'ok' } });
    expect(agentRes.ok && Object.keys(Object(agentRes.data))).toEqual(['a']);
  });

  test('preserves root undefined refusal, z.date(), throwing extra getters, and cycle-safe onStripped', () => {
    expect(validateDeclaredOutput(Out, undefined).ok).toBe(false);
    expect(validateDeclaredOutput(undefined, undefined)).toEqual({
      ok: true,
      data: undefined,
    });

    const at = new Date(0);
    const dated = validateDeclaredOutput(z.object({ at: z.date() }), { at });
    expect(dated.ok && dated.data).toEqual({ at });
    if (dated.ok) {
      expect(z.object({ at: z.date() }).parse(dated.data).at).toBe(at);
    }

    // Throwing extra getter on strip-mode schema and z.unknown() must never be invoked
    let getterCalls = 0;
    const withThrowingGetter = {
      id: '1',
      dropped: undefined,
      get secret(): never {
        getterCalls += 1;
        throw new Error('boom');
      },
    };
    const stripRes = validateHandlerOutput(
      z.object({ id: z.string() }),
      withThrowingGetter,
    );
    expect(stripRes).toEqual({ ok: true, data: { id: '1' } });
    expect(getterCalls).toBe(0);
    expect(validateHandlerOutput(z.unknown(), withThrowingGetter).ok).toBe(true);
    expect(getterCalls).toBe(0);

    // onStripped: no false positive for undefined keys, still flags real excess keys, cycle-safe
    const stripped: string[] = [];
    validateHandlerOutput(
      z.object({ data: z.json(), opt: z.string().optional() }),
      { data: { kept: 1, dropped: undefined }, opt: undefined, leaked: 'real' },
      (paths) => stripped.push(...paths),
    );
    expect(stripped).toEqual(['leaked']);

    const cyclic: Record<string, unknown> = { name: 'root' };
    cyclic.self = cyclic;
    const cyclicStripped: string[] = [];
    expect(
      validateHandlerOutput(z.unknown(), cyclic, (paths) => cyclicStripped.push(...paths))
        .ok,
    ).toBe(true);
    expect(cyclicStripped).toEqual([]);
  });
});

describe('omitUndefinedProperties and projectJsonSafe edge cases', () => {
  test('fast-path avoids cloning, and cloning preserves cycles, DAGs, deep nesting, null-proto, sparse arrays, and Proxy safety', () => {
    const clean = { a: 1, nested: [1, { b: 'ok' }], at: new Date(0) };
    expect(omitUndefinedProperties(clean)).toBe(clean);

    // Cycle where child is visited before root's undefined key
    const root: Record<string, unknown> = {};
    const child: Record<string, unknown> = { parent: root, kept: 1 };
    root.child = child;
    root.dropped = undefined;
    const cloned = omitUndefinedProperties(root);
    expect(cloned).not.toBe(root);
    expect(typeof cloned === 'object' && cloned !== null && 'dropped' in cloned).toBe(
      false,
    );
    const clonedChild = Reflect.get(Object(cloned), 'child');
    expect(clonedChild).not.toBe(child);
    expect(Reflect.get(Object(clonedChild), 'kept')).toBe(1);
    expect(Reflect.get(Object(clonedChild), 'parent')).toBe(cloned);
    expect('dropped' in Object(Reflect.get(Object(clonedChild), 'parent'))).toBe(false);

    // 40-level DAG diamond (2^40 paths) finishes in O(V+E) with shared identity preserved
    let dag: Record<string, unknown> = { kept: 1, dropped: undefined };
    for (let i = 0; i < 40; i += 1) dag = { left: dag, right: dag };
    const dagOut = z.record(z.string(), z.unknown()).parse(omitUndefinedProperties(dag));
    expect(dagOut.left).toBe(dagOut.right);

    // 15,000-level deep chain runs iteratively without call-stack overflow
    let deep: Record<string, unknown> = { kept: 1, dropped: undefined };
    for (let i = 0; i < 15_000; i += 1) deep = { next: deep };
    let cursor: unknown = omitUndefinedProperties(deep);
    for (let i = 0; i < 15_000; i += 1) {
      cursor = Reflect.get(Object(cursor), 'next');
    }
    expect(cursor).toEqual({ kept: 1 });
    expect('dropped' in Object(cursor)).toBe(false);

    // null-prototype, sparse arrays, Array subclass, Uint8Array, throwing Proxy, and own __proto__
    const nullProto = Object.assign(Object.create(null), {
      kept: 1,
      dropped: undefined,
    });
    const clonedNull = omitUndefinedProperties(nullProto);
    expect(Object.getPrototypeOf(clonedNull)).toBeNull();
    expect(Reflect.get(Object(clonedNull), 'kept')).toBe(1);
    expect('dropped' in Object(clonedNull)).toBe(false);

    const sparse: unknown[] = [];
    sparse[2] = { kept: 1, dropped: undefined };
    const clonedSparse = omitUndefinedProperties(sparse);
    expect(Array.isArray(clonedSparse)).toBe(true);
    if (Array.isArray(clonedSparse)) {
      expect(clonedSparse.length).toBe(3);
      expect(0 in clonedSparse).toBe(false);
      expect(clonedSparse[2]).toEqual({ kept: 1 });
    }

    class SubArray extends Array<unknown> {}
    const sub = new SubArray({ kept: 1, dropped: undefined });
    expect(omitUndefinedProperties(sub)).toBe(sub);
    const bytes = new Uint8Array([1, 2]);
    expect(omitUndefinedProperties({ bytes, dropped: undefined })).toEqual({ bytes });

    const throwingProxy = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error('revoked');
        },
      },
    );
    const withProxy = omitUndefinedProperties({
      dropped: undefined,
      proxy: throwingProxy,
    });
    expect(Reflect.get(Object(withProxy), 'proxy')).toBe(throwingProxy);

    const withProto = JSON.parse('{"__proto__":{"polluted":true},"kept":1}');
    withProto.dropped = undefined;
    const clonedProto = omitUndefinedProperties(withProto);
    expect(Reflect.get(Object.prototype, 'polluted')).toBeUndefined();
    expect(Object.hasOwn(Object(clonedProto), '__proto__')).toBe(true);
    expect('dropped' in Object(clonedProto)).toBe(false);
  });

  test('projectJsonSafe and stringifyJsonSafe keep wire parity, strip __proto__, and omit undefined in fallback', () => {
    const withUndefined = projectJsonSafe({ data: { kept: 1, dropped: undefined } }, 2);
    expect(withUndefined.value).toEqual({ data: { kept: 1 } });
    expect(
      'dropped' in
        z.object({ data: z.record(z.string(), z.unknown()) }).parse(withUndefined.value)
          .data,
    ).toBe(false);
    expect(JSON.parse(withUndefined.text)).toEqual(withUndefined.value);

    // Own __proto__ key: stripped from both value and text, no prototype pollution
    const protoInput = JSON.parse('{"__proto__":{"admin":true},"ok":1}');
    const protoProjected = projectJsonSafe(protoInput);
    expect(protoProjected.value).toEqual({ ok: 1 });
    expect(protoProjected.text).toBe('{"ok":1}');
    expect(Reflect.get(Object.prototype, 'admin')).toBeUndefined();

    // Fallback path (cycle + BigInt + undefined key): undefined key is dropped, not turned into null
    const cyclic: Record<string, unknown> = {
      name: 'root',
      dropped: undefined,
      count: 42n,
    };
    cyclic.self = cyclic;
    const projectedCycle = projectJsonSafe(cyclic);
    expect(projectedCycle.value).toEqual({
      name: 'root',
      count: '42',
      self: '[circular]',
    });
    expect('dropped' in Object(projectedCycle.value)).toBe(false);
    expect(JSON.parse(stringifyJsonSafe(cyclic))).toEqual({
      name: 'root',
      count: '42',
      self: '[circular]',
    });

    // -0 and top-level undefined / non-JSON values
    const negZero = projectJsonSafe(-0);
    expect(Object.is(negZero.value, 0)).toBe(true);
    expect(negZero.text).toBe('0');
    expect(projectJsonSafe(undefined)).toEqual({ value: null, text: 'null' });
    expect(stringifyJsonSafe(undefined)).toBe('null');
    expect(projectJsonSafe(() => 1)).toEqual({ value: null, text: 'null' });
    expect(projectJsonSafe(Symbol('x'))).toEqual({ value: null, text: 'null' });
    expect(stringifyJsonSafe(() => 1)).toBe('null');

    // Fallback path keeps value strictly equal to JSON.parse(text) even with NaN/Infinity/-0
    const mixedFallback = projectJsonSafe({
      id: 9n,
      bad: Number.NaN,
      inf: Number.POSITIVE_INFINITY,
      neg: -0,
    });
    expect(mixedFallback.value).toEqual(JSON.parse(mixedFallback.text));
    expect(mixedFallback.value).toEqual({ id: '9', bad: null, inf: null, neg: 0 });
  });

  test('fallback projectJsonSafe and stringifyJsonSafe do not mask secret-shaped strings alongside bigint or cycles', () => {
    const withBigInt: Record<string, unknown> = {
      count: 100n,
      authorization: 'Bearer test-token',
      header: 'Bearer another-token-value',
      apiKey: 'sk-proj-abcdefghijklmnopqrstuvwxyz123456',
      password: 'plain-payload-password',
      dropped: undefined,
    };
    const projectedBigInt = projectJsonSafe(withBigInt, 2);
    expect(projectedBigInt.value).toEqual({
      count: '100',
      authorization: 'Bearer test-token',
      header: 'Bearer another-token-value',
      apiKey: 'sk-proj-abcdefghijklmnopqrstuvwxyz123456',
      password: 'plain-payload-password',
    });
    expect(projectedBigInt.value).toEqual(JSON.parse(projectedBigInt.text));
    expect('dropped' in Object(projectedBigInt.value)).toBe(false);
    expect(JSON.parse(stringifyJsonSafe(withBigInt))).toEqual(projectedBigInt.value);

    const cyclic: Record<string, unknown> = {
      note: 'Bearer test-token',
      nested: { auth: 'Bearer test-token', count: 7n },
      dropped: undefined,
    };
    cyclic.self = cyclic;
    const projectedCyclic = projectJsonSafe(cyclic);
    expect(projectedCyclic.value).toEqual({
      note: 'Bearer test-token',
      nested: { auth: 'Bearer test-token', count: '7' },
      self: '[circular]',
    });
    expect(projectedCyclic.value).toEqual(JSON.parse(projectedCyclic.text));
    expect(JSON.parse(stringifyJsonSafe(cyclic))).toEqual(projectedCyclic.value);
  });
});
