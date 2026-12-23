import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { createDeferredAgentToolSurface } from '../src/entrypoints/agent-runtime';
import { defineContract } from '../src/entrypoints/contract';
import { generateOpenApiDocument, implement } from '../src/entrypoints/server';
import { buildSurfaceManifest } from '../src/entrypoints/testing';
import { defineRuntimeTool, mountAgentTools } from '../src/entrypoints/tools';
import { validateMcpSchemas } from '../src/entrypoints/tools/mcp';
import { isRecord } from '../src/internal/typed';
import { toJsonSchema, toJsonSchemaReadonly } from '../src/json-schema/json-schema';
import { buildMcpServer } from '../src/tools/mcp/mount';
import { prepareMcpServerSurface, prepareMcpSurface } from '../src/tools/mcp/prepare';
import type { RuntimeToolDefinition } from '../src/tools/runtime-tool-declaration';
import { buildToolPresentationSchema } from '../src/tools/schema/presentation';

function lazyObjectProbe(fields: z.ZodRawShape = { query: z.string() }): {
  schema: z.ZodType;
  count: () => number;
} {
  let calls = 0;
  const inner = z.object(fields);
  const schema = z.lazy(() => {
    calls += 1;
    return inner;
  });
  return {
    schema,
    count: () => calls,
  };
}

function recordProp(
  container: unknown,
  key: string,
): Record<string, unknown> | undefined {
  if (!isRecord(container)) return undefined;
  const value = container[key];
  return isRecord(value) ? value : undefined;
}

describe('tool presentation and JSON Schema memoization', () => {
  test('createDeferredAgentToolSurface reuses presentation schemas across init and repeated mounts', () => {
    const inputProbe = lazyObjectProbe({ query: z.string() });
    const runtimeProbe = lazyObjectProbe({ key: z.string() });

    const contract = defineContract(
      { prefix: 'notes' },
      {
        search: {
          method: 'POST',
          path: '/search',
          desc: 'Search notes',
          input: inputProbe.schema,
          output: z.object({ hits: z.array(z.string()) }),
        },
      },
    );
    const service = implement(contract, { search: () => ({ hits: [] }) });
    const runtimeTool = defineRuntimeTool({
      name: 'lookup_note',
      description: 'Lookup note',
      identity: { serviceName: 'notes', action: 'lookup', method: 'GET', effect: 'read' },
      input: z.object({ target: runtimeProbe.schema }),
      handler: () => undefined,
    });

    const deferred = createDeferredAgentToolSurface({
      services: [service],
      runtimeTools: [runtimeTool],
      search: {
        name: 'tool_search',
        maxQueryBytes: 1024,
        maxResults: 5,
        maxResultBytes: 16_384,
      },
      activation: { maxSelectedTools: 5, maxActiveTools: 10, maxSchemaBytes: 65_536 },
    });

    const inputAfterInit = inputProbe.count();
    const runtimeAfterInit = runtimeProbe.count();
    expect(inputAfterInit).toBeGreaterThan(0);
    expect(runtimeAfterInit).toBeGreaterThan(0);

    const runCtx = {
      run: {
        schemaVersion: 1 as const,
        id: 'run-1',
        conversationId: 'conv-1',
        inputMessageIds: ['msg-1'],
        assistantMessageId: 'asst-1',
        state: 'running' as const,
        revision: 1,
        createdAt: '2026-12-09T00:00:00.000Z',
        updatedAt: '2026-12-09T00:00:00.000Z',
      },
      context: {},
      signal: new AbortController().signal,
      toolFenceLifecycle: { beforeHandle: () => undefined },
    };
    const mount1 = deferred.mount(runCtx, { access: { open: 'public' } });
    const mount2 = deferred.mount(runCtx, { access: { open: 'public' } });
    const mount3 = mountAgentTools([service], {
      runtimeTools: [runtimeTool],
      access: { open: 'public' },
    });

    // Zero additional Zod → JSON Schema conversions on repeated mounts.
    expect(inputProbe.count()).toBe(inputAfterInit);
    expect(runtimeProbe.count()).toBe(runtimeAfterInit);
    expect(mount1.search_note?.inputSchema).toBe(mount2.search_note?.inputSchema);
    expect(mount1.search_note?.inputSchema).toBe(mount3.search_note?.inputSchema);
    expect(mount1.lookup_note?.inputSchema).toBe(mount2.lookup_note?.inputSchema);
  });

  test('MCP preparation compiles each tool once and shares throw-validated schemas with Agent', () => {
    const inputProbe = lazyObjectProbe({ title: z.string() });
    const outputProbe = lazyObjectProbe({ id: z.string() });
    const runtimeProbe = lazyObjectProbe({ token: z.string() });

    const contract = defineContract(
      { prefix: 'tasks' },
      {
        create: {
          method: 'POST',
          path: '/',
          desc: 'Create task',
          input: inputProbe.schema,
          output: outputProbe.schema,
        },
      },
    );
    const service = implement(contract, { create: () => ({ id: '1' }) });
    const runtimeTool = defineRuntimeTool({
      name: 'inspect_task',
      description: 'Inspect task',
      identity: {
        serviceName: 'tasks',
        action: 'inspect',
        method: 'GET',
        effect: 'read',
      },
      input: z.object({ ref: runtimeProbe.schema }),
      output: outputProbe.schema,
      handler: () => ({ id: '1' }),
    });

    // Baseline: exact single conversion count for each shape (top-level input, output, nested runtime).
    const prepared1 = prepareMcpServerSurface({
      services: [service],
      runtimeTools: [runtimeTool],
    });
    const inputAfterFirst = inputProbe.count();
    const outputAfterFirst = outputProbe.count();
    const runtimeAfterFirst = runtimeProbe.count();
    expect(inputAfterFirst).toBeGreaterThan(0);
    expect(outputAfterFirst).toBeGreaterThan(0);
    expect(runtimeAfterFirst).toBeGreaterThan(0);

    // Compare against a fresh single buildToolPresentationSchema to confirm prepareMcpServerSurface built each input only once (not 'any' + 'throw').
    const freshInput = lazyObjectProbe({ title: z.string() });
    buildToolPresentationSchema({
      inputSchema: freshInput.schema,
      unrepresentable: 'throw',
    });
    expect(inputAfterFirst).toBe(freshInput.count());
    const freshRuntime = lazyObjectProbe({ token: z.string() });
    buildToolPresentationSchema({
      inputSchema: z.object({ ref: freshRuntime.schema }),
      unrepresentable: 'throw',
    });
    expect(runtimeAfterFirst).toBe(freshRuntime.count());

    const prepared2 = prepareMcpServerSurface({
      services: [service],
      runtimeTools: [runtimeTool],
    });
    const preparedContracts = prepareMcpSurface([service]);
    const agentTools = mountAgentTools([service], {
      runtimeTools: [runtimeTool],
      access: { open: 'public' },
    });
    buildMcpServer({
      serverInfo: { name: 'cache-test', version: '1.0.0' },
      services: [service],
      runtimeTools: [runtimeTool],
      access: { open: 'public' },
    });

    expect(inputProbe.count()).toBe(inputAfterFirst);
    expect(outputProbe.count()).toBe(outputAfterFirst);
    expect(runtimeProbe.count()).toBe(runtimeAfterFirst);

    const mcpTool = prepared1.contractTools[0];
    expect(mcpTool).toBeDefined();
    expect(Object.isFrozen(mcpTool?.mountable)).toBe(true);
    expect(mcpTool?.mountable.presentationSchema).toBe(mcpTool?.inputSchema);
    expect(prepared2.contractTools[0]?.inputSchema).toBe(mcpTool?.inputSchema);
    expect(preparedContracts[0]?.inputSchema).toBe(mcpTool?.inputSchema);
    expect(agentTools.create_task?.inputSchema).toBe(mcpTool?.inputSchema);
  });

  test('MCP preparation still throws eagerly on extend conflicts, merge conflicts, duplicate names, and invalid runtime tools under policy skip', () => {
    const contract = defineContract(
      { prefix: 'items' },
      {
        create: {
          method: 'POST',
          path: '/',
          desc: 'Create item',
          input: z.object({ tenantId: z.string() }),
          output: z.object({ ok: z.boolean() }),
        },
      },
    );
    const service = implement(contract, { create: () => ({ ok: true }) });

    expect(() =>
      prepareMcpSurface([service], {
        extend: { schema: { tenantId: z.string() }, resolve: () => ({}) },
        schemaValidation: { policy: 'skip' },
      }),
    ).toThrow(/Tool extend conflict/);

    const conflictingParams = defineContract(
      { prefix: 'bad' },
      {
        update: {
          method: 'POST',
          path: '/:id',
          desc: 'Update',
          params: z.object({ id: z.string() }),
          input: z.object({ id: z.string() }),
          output: z.object({ ok: z.boolean() }),
        },
      },
    );
    const conflictService = implement(conflictingParams, {
      update: () => ({ ok: true }),
    });
    expect(() =>
      prepareMcpSurface([conflictService], { schemaValidation: { policy: 'skip' } }),
    ).toThrow(/Schema merge conflict/);

    const collidingRuntime = defineRuntimeTool({
      name: 'create_item',
      description: 'Colliding runtime tool',
      identity: { serviceName: 'rt', action: 'create', method: 'POST', effect: 'write' },
      input: z.object({ x: z.string() }),
      handler: () => undefined,
    });
    expect(() =>
      prepareMcpServerSurface(
        { services: [service], runtimeTools: [collidingRuntime] },
        { schemaValidation: { policy: 'skip' } },
      ),
    ).toThrow(/Duplicate MCP tool name/);

    // Plain RuntimeToolDefinition bypassing defineRuntimeTool still fails runtimeToolIdentity before policy:'skip'.
    const badRuntime: RuntimeToolDefinition = {
      name: 'bad_read_hint',
      description: 'Invalid read annotation',
      identity: { serviceName: 'rt', action: 'bad', method: 'POST', effect: 'write' },
      annotations: { readOnlyHint: true },
      input: z.object({ x: z.string() }),
      handler: () => undefined,
    };
    expect(() =>
      prepareMcpServerSurface(
        { services: [], runtimeTools: [badRuntime] },
        { schemaValidation: { policy: 'skip' } },
      ),
    ).toThrow(/readOnlyHint/);

    // Invalid depth options and structural schema merge conflicts must never be swallowed by policy:'skip'.
    expect(() =>
      prepareMcpSurface([service], {
        inputNestingDepth: 0,
        schemaValidation: { policy: 'skip' },
      }),
    ).toThrow(/inputNestingDepth/);
    expect(() =>
      prepareMcpServerSurface(
        { services: [service] },
        { inputRecursionDepth: 0, schemaValidation: { policy: 'skip' } },
      ),
    ).toThrow(/inputRecursionDepth/);
    expect(() =>
      validateMcpSchemas({ services: [service], inputNestingDepth: 0, policy: 'skip' }),
    ).toThrow(/inputNestingDepth/);
    expect(() =>
      buildSurfaceManifest({
        services: [service],
        mcpPreparation: { inputRecursionDepth: 0, schemaValidation: { policy: 'skip' } },
      }),
    ).toThrow(/inputRecursionDepth/);
    expect(() =>
      buildSurfaceManifest({
        services: [conflictService],
        mcpPreparation: { schemaValidation: { policy: 'skip' } },
      }),
    ).toThrow(/Schema merge conflict/);

    // Refined or lazy object input colliding with extend must also throw eagerly under policy:'skip'.
    const lazyExtendConflict = defineContract(
      { prefix: 'lazyext' },
      {
        create: {
          method: 'POST',
          path: '/',
          desc: 'Lazy extend conflict',
          input: z.lazy(() => z.object({ tenantId: z.string() })),
          output: z.object({ ok: z.boolean() }),
        },
      },
    );
    const lazyExtendService = implement(lazyExtendConflict, {
      create: () => ({ ok: true }),
    });
    expect(() =>
      prepareMcpSurface([lazyExtendService], {
        extend: { schema: { tenantId: z.string() }, resolve: () => ({}) },
        schemaValidation: { policy: 'skip' },
      }),
    ).toThrow(/Schema merge conflict/);
  });

  test('generateOpenApiDocument reuses cached JSON schemas and isolates caller mutations', () => {
    const inputProbe = lazyObjectProbe({ name: z.string() });
    const outputProbe = lazyObjectProbe({ id: z.string() });
    const contract = defineContract(
      { prefix: 'users' },
      {
        create: {
          method: 'POST',
          path: '/',
          desc: 'Create user',
          input: inputProbe.schema,
          output: outputProbe.schema,
        },
      },
    );
    const service = implement(contract, { create: () => ({ id: 'u1' }) });

    const doc1 = generateOpenApiDocument({
      services: [service],
      info: { title: 'API', version: '1.0.0' },
    });
    const inputAfterFirst = inputProbe.count();
    const outputAfterFirst = outputProbe.count();
    expect(inputAfterFirst).toBeGreaterThan(0);
    expect(outputAfterFirst).toBeGreaterThan(0);

    const doc2 = generateOpenApiDocument({
      services: [service],
      info: { title: 'API', version: '1.0.0' },
    });
    expect(inputProbe.count()).toBe(inputAfterFirst);
    expect(outputProbe.count()).toBe(outputAfterFirst);
    expect(doc1).toEqual(doc2);

    // Mutating the returned OpenAPI schema must not poison subsequent calls.
    const post = recordProp(doc1.paths['/users'], 'post');
    const requestBody = recordProp(post, 'requestBody');
    const content = recordProp(requestBody, 'content');
    const jsonContent = recordProp(content, 'application/json');
    const schemaObj = recordProp(jsonContent, 'schema');
    expect(schemaObj).toBeDefined();
    if (schemaObj) schemaObj.title = 'MUTATED';

    const doc3 = generateOpenApiDocument({
      services: [service],
      info: { title: 'API', version: '1.0.0' },
    });
    expect(inputProbe.count()).toBe(inputAfterFirst);
    expect(JSON.stringify(doc3)).not.toContain('MUTATED');
  });

  test('toJsonSchema isolates mutations, preserves own __proto__, and never reuses any-cache for throw', () => {
    const protoSchema = z.object({ ['__proto__']: z.string(), name: z.string() });
    const readonlyCached = toJsonSchemaReadonly(
      protoSchema,
      'input',
      'throw',
      'draft-2020-12',
    );
    // Strips non-enumerable ~standard so cached values hold no back-reference to the ZodType key.
    expect(Object.hasOwn(readonlyCached, '~standard')).toBe(false);
    const first = toJsonSchema(protoSchema, 'input', 'throw', 'draft-2020-12');
    first.title = 'MUTATED';
    const second = toJsonSchema(protoSchema, 'input', 'throw', 'draft-2020-12');
    expect(second.title).toBeUndefined();
    const props = recordProp(second, 'properties');
    expect(props !== undefined && Object.hasOwn(props, '__proto__')).toBe(true);

    const unrepresentable = z.object({ when: z.date() });
    const degraded = toJsonSchema(unrepresentable, 'input', 'any', 'draft-07');
    expect(degraded.type).toBe('object');
    expect(() => toJsonSchema(unrepresentable, 'input', 'throw', 'draft-07')).toThrow();
  });

  test('buildToolPresentationSchema handles swapped params/input, onInputNestingOpened replay, mutable extend/defaults, and bounded depths', () => {
    const schemaA = z.object({ a: z.string() }).strict();
    const schemaB = z.object({ b: z.number() });
    const ab = buildToolPresentationSchema({
      paramsSchema: schemaA,
      inputSchema: schemaB,
    });
    const ba = buildToolPresentationSchema({
      paramsSchema: schemaB,
      inputSchema: schemaA,
    });
    expect(ab.additionalProperties).toBeUndefined();
    expect(ba.additionalProperties).toBe(false);

    // onInputNestingOpened replay even when first call had no callback, and throwing callback does not poison cache.
    const deep = z.object({
      level1: z.object({
        level2: z.object({
          leaf: z.string(),
        }),
      }),
    });
    const warm = buildToolPresentationSchema({ inputSchema: deep, inputNestingDepth: 2 });
    const throwingPaths: string[] = [];
    expect(() =>
      buildToolPresentationSchema({
        inputSchema: deep,
        inputNestingDepth: 2,
        onInputNestingOpened: (path) => {
          throwingPaths.push(path);
          throw new Error('observer boom');
        },
      }),
    ).toThrow('observer boom');
    expect(throwingPaths).toEqual(['level1.level2']);

    const replayed: string[] = [];
    const hit = buildToolPresentationSchema({
      inputSchema: deep,
      inputNestingDepth: 2,
      onInputNestingOpened: (path) => replayed.push(path),
    });
    expect(hit).toBe(warm);
    expect(replayed).toEqual(['level1.level2']);

    // In-place extendSchema mutation and key reorder invalidate stale entries.
    const baseInput = z.object({ id: z.string() });
    const extendSchema: Record<string, z.ZodType> = {
      tenantId: z.string(),
      region: z.string(),
    };
    const ext1 = buildToolPresentationSchema({ inputSchema: baseInput, extendSchema });
    const ext1Props = recordProp(ext1, 'properties');
    expect(ext1Props ? Object.keys(ext1Props) : []).toEqual(['tenantId', 'region', 'id']);
    extendSchema.tenantId = z.number();
    const ext2 = buildToolPresentationSchema({ inputSchema: baseInput, extendSchema });
    expect(recordProp(recordProp(ext2, 'properties'), 'tenantId')?.type).toBe('number');
    delete extendSchema.tenantId;
    extendSchema.tenantId = z.number();
    const ext3 = buildToolPresentationSchema({ inputSchema: baseInput, extendSchema });
    const ext3Props = recordProp(ext3, 'properties');
    expect(ext3Props ? Object.keys(ext3Props) : []).toEqual(['region', 'tenantId', 'id']);

    // Mutable defaults (including nested arrays and explicit undefined) reflect current values without re-running z.toJSONSchema.
    const defaultsProbe = lazyObjectProbe({
      tags: z.array(z.string()),
      mode: z.string(),
    });
    const tags = ['a'];
    const defaults: Record<string, unknown> = { tags, mode: 'fast' };
    const def1 = buildToolPresentationSchema({
      inputSchema: defaultsProbe.schema,
      defaults,
    });
    const afterFirstDefaults = defaultsProbe.count();
    expect(afterFirstDefaults).toBeGreaterThan(0);
    expect(recordProp(recordProp(def1, 'properties'), 'tags')?.default).toEqual(['a']);

    tags.push('b');
    defaults.mode = undefined;
    const def2 = buildToolPresentationSchema({
      inputSchema: defaultsProbe.schema,
      defaults,
    });
    expect(recordProp(recordProp(def2, 'properties'), 'tags')?.default).toEqual([
      'a',
      'b',
    ]);
    expect(def2.required).toEqual([]);
    expect(defaultsProbe.count()).toBe(afterFirstDefaults);

    // Cold-miss throwing onInputNestingOpened still caches cleanly and replays on next hit.
    const coldDeep = z.object({
      a: z.object({
        b: z.object({
          c: z.string(),
        }),
      }),
    });
    const coldThrowingPaths: string[] = [];
    expect(() =>
      buildToolPresentationSchema({
        inputSchema: coldDeep,
        inputNestingDepth: 2,
        onInputNestingOpened: (path) => {
          coldThrowingPaths.push(path);
          throw new Error('cold observer boom');
        },
      }),
    ).toThrow('cold observer boom');
    expect(coldThrowingPaths).toEqual(['a.b']);
    const coldReplayed: string[] = [];
    const afterColdThrow = buildToolPresentationSchema({
      inputSchema: coldDeep,
      inputNestingDepth: 2,
      onInputNestingOpened: (path) => coldReplayed.push(path),
    });
    expect(coldReplayed).toEqual(['a.b']);
    expect(
      buildToolPresentationSchema({ inputSchema: coldDeep, inputNestingDepth: 2 }),
    ).toBe(afterColdThrow);

    // extendCompiledCache compiles a shared extendSchema once across different inputSchemas.
    const extendLazy = lazyObjectProbe({ org: z.string() });
    const sharedExtend: Record<string, z.ZodType> = { ctx: extendLazy.schema };
    buildToolPresentationSchema({
      inputSchema: z.object({ x: z.string() }),
      extendSchema: sharedExtend,
    });
    const afterFirstExtend = extendLazy.count();
    expect(afterFirstExtend).toBeGreaterThan(0);
    buildToolPresentationSchema({
      inputSchema: z.object({ y: z.number() }),
      extendSchema: sharedExtend,
    });
    expect(extendLazy.count()).toBe(afterFirstExtend);

    // Bounded FIFO eviction at MAX_VARIANTS_PER_SCHEMA = 16 (I10).
    // Use a deep schema so depth=1 triggers limitInputNesting and allocates a fresh object on cache miss.
    const evictionSchema = z.object({ a: z.object({ b: z.object({ c: z.string() }) }) });
    const d1 = buildToolPresentationSchema({
      inputSchema: evictionSchema,
      inputNestingDepth: 1,
    });
    for (let depth = 2; depth <= 16; depth++) {
      buildToolPresentationSchema({
        inputSchema: evictionSchema,
        inputNestingDepth: depth,
      });
    }
    const d17 = buildToolPresentationSchema({
      inputSchema: evictionSchema,
      inputNestingDepth: 17,
    });
    expect(
      buildToolPresentationSchema({ inputSchema: evictionSchema, inputNestingDepth: 17 }),
    ).toBe(d17);
    expect(
      buildToolPresentationSchema({ inputSchema: evictionSchema, inputNestingDepth: 1 }),
    ).not.toBe(d1);

    // Invalid depth arguments still fail before cache lookup.
    expect(() =>
      buildToolPresentationSchema({ inputSchema: deep, inputNestingDepth: 0 }),
    ).toThrow();
    expect(() =>
      buildToolPresentationSchema({ inputSchema: deep, inputRecursionDepth: 0 }),
    ).toThrow();
  });
});
