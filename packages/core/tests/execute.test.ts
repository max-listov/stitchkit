import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { AppError } from '../src/entrypoints/contract';
import type { MethodDef, OperationIdentity } from '../src/server/types';
import { executeToolMethod } from '../src/tools/execute';
import type {
  AfterToolCallOptions,
  BeforeToolCallOptions,
  ToolCallHooks,
  ToolErrorOptions,
} from '../src/tools/execute-hooks';
import type { ToolResult } from '../src/tools/execute-result';
import { shaped } from './support/narrow';

function makeMethod(
  overrides: Partial<MethodDef<unknown, unknown, unknown>> = {},
): MethodDef<unknown, unknown, unknown> {
  return {
    method: 'POST',
    path: '/',
    serviceName: 'test',
    key: 'test',
    desc: 'test',
    outputSchema: z.unknown(),
    handler: () => ({ ok: true }),
    ...overrides,
  };
}

describe('executeToolMethod', () => {
  test('success — returns ok result', async () => {
    const method = makeMethod({
      handler: () => ({ users: ['Alice'] }),
    });
    const result = await executeToolMethod(method, {
      toolName: 'test_tool',
      rawArgs: {},
      context: { source: 'mcp' },
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data).toEqual({ users: ['Alice'] });
  });

  test('null/undefined no-output handler → { status: ok }', async () => {
    for (const value of [null, undefined]) {
      const method = makeMethod({ outputSchema: undefined, handler: () => value });
      const result = await executeToolMethod(method, {
        toolName: 'test',
        rawArgs: {},
        context: { source: 'agent' },
      });
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.data).toEqual({ status: 'ok' });
    }
  });

  test('rejects undeclared tool data and undefined declared output', async () => {
    const undeclared = await executeToolMethod(
      makeMethod({ outputSchema: undefined, handler: () => ({ leaked: true }) }),
      { toolName: 'test', rawArgs: {}, context: { source: 'agent' } },
    );
    expect(undeclared).toEqual({
      ok: false,
      code: 'INTERNAL_SERVER_ERROR',
      details: { message: 'Handler returned data but the contract declares no output' },
    });

    const missing = await executeToolMethod(
      makeMethod({ outputSchema: z.unknown(), handler: () => undefined }),
      { toolName: 'test', rawArgs: {}, context: { source: 'mcp' } },
    );
    expect(missing).toEqual({
      ok: false,
      code: 'INTERNAL_SERVER_ERROR',
      details: {
        message: 'Handler returned undefined but the contract declares an output',
      },
    });
  });

  test('preserves null when a tool output schema declares it', async () => {
    const result = await executeToolMethod(
      makeMethod({
        outputSchema: z.object({ id: z.string() }).nullable(),
        handler: () => null,
      }),
      { toolName: 'nullable', rawArgs: {}, context: { source: 'mcp' } },
    );
    expect(result).toEqual({ ok: true, data: null });
  });

  test('validates params', async () => {
    const method = makeMethod({
      paramsSchema: z.object({ id: z.string() }),
      handler: (ctx) => ({ id: ctx.params }),
    });

    const result = await executeToolMethod(method, {
      toolName: 'test',
      rawArgs: { id: 123 },
      context: { source: 'mcp' },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('VALIDATION_ERROR');
      expect(shaped(result.details, z.record(z.string(), z.string())).message).toContain(
        'params',
      );
    }
  });

  test('validates input', async () => {
    const method = makeMethod({
      inputSchema: z.object({ name: z.string() }),
      handler: () => 'ok',
    });

    const result = await executeToolMethod(method, {
      toolName: 'test',
      rawArgs: { name: 42 },
      context: { source: 'mcp' },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('VALIDATION_ERROR');
      expect(shaped(result.details, z.record(z.string(), z.string())).message).toContain(
        'input',
      );
    }
  });

  test('parses params + input from flat args', async () => {
    const method = makeMethod({
      paramsSchema: z.object({ id: z.string() }),
      inputSchema: z.object({ name: z.string() }),
      handler: (ctx) => ({ id: ctx.params, name: ctx.input }),
    });

    const result = await executeToolMethod(method, {
      toolName: 'test',
      rawArgs: { id: 'abc', name: 'Max' },
      context: { source: 'agent' },
    });
    expect(result.ok).toBe(true);
  });

  test('a union with a CONSTRAINED string member is never silently JSON-parsed (MCP path)', async () => {
    // The coercion rule is decided by the union MEMBER, not by whether this
    // value happens to validate. Each value below WOULD validate if parsed
    // (number / object branch) — so a passing call would prove corruption; the
    // only correct outcome is a loud validation failure on the raw string.
    const cases: Array<{ member: z.ZodType; value: string }> = [
      { member: z.uuid(), value: '123' },
      { member: z.email(), value: '123' },
      { member: z.string().min(4), value: '123' },
      { member: z.cuid2(), value: '{"a":"b"}' },
    ];
    for (const { member, value } of cases) {
      const method = makeMethod({
        inputSchema: z.object({
          target: z.union([member, z.number(), z.object({ a: z.string() })]),
        }),
        handler: (ctx) => ctx.input,
      });
      const result = await executeToolMethod(
        method,
        { toolName: 'test', rawArgs: { target: value }, context: { source: 'mcp' } },
        { coerceJson: true },
      );
      expect(result.ok).toBe(false);
    }
  });

  test('a string valid for the string member arrives as the string, not a parsed number', async () => {
    let received: unknown;
    const method = makeMethod({
      inputSchema: z.object({ target: z.union([z.string().min(2), z.number()]) }),
      outputSchema: z.unknown(),
      handler: (ctx) => {
        received = shaped(ctx.input, z.looseObject({ target: z.unknown() })).target;
        return { ok: true };
      },
    });
    const result = await executeToolMethod(
      method,
      { toolName: 'test', rawArgs: { target: '123' }, context: { source: 'mcp' } },
      { coerceJson: true },
    );
    expect(result.ok).toBe(true);
    expect(received).toBe('123');
  });

  test('a union WITHOUT a string member still repairs a double-serialized value (MCP path)', async () => {
    let received: unknown;
    const method = makeMethod({
      inputSchema: z.object({
        target: z.union([z.array(z.string()), z.object({ a: z.string() })]),
      }),
      outputSchema: z.unknown(),
      handler: (ctx) => {
        received = shaped(ctx.input, z.looseObject({ target: z.unknown() })).target;
        return { ok: true };
      },
    });
    const result = await executeToolMethod(
      method,
      { toolName: 'test', rawArgs: { target: '["a","b"]' }, context: { source: 'mcp' } },
      { coerceJson: true },
    );
    expect(result.ok).toBe(true);
    expect(received).toEqual(['a', 'b']);
  });

  test('handler AppError → structured error', async () => {
    const method = makeMethod({
      handler: () => {
        throw new AppError('NOT_FOUND', {
          message: 'User not found',
          status: 404,
          hint: 'Try list endpoint',
        });
      },
    });

    const result = await executeToolMethod(method, {
      toolName: 'test',
      rawArgs: {},
      context: { source: 'mcp' },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('NOT_FOUND');
      expect(result.hint).toBe('Try list endpoint');
    }
  });

  test('handler generic error → INTERNAL_SERVER_ERROR', async () => {
    const method = makeMethod({
      handler: () => {
        throw new Error('DB connection failed');
      },
    });

    const result = await executeToolMethod(method, {
      toolName: 'test',
      rawArgs: {},
      context: { source: 'mcp' },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('INTERNAL_SERVER_ERROR');
  });

  test('passes context fields to handler', async () => {
    let captured: Record<string, unknown> = {};
    const method = makeMethod({
      handler: (ctx) => {
        captured = { ...ctx };
        return 'ok';
      },
    });

    await executeToolMethod(method, {
      toolName: 'test',
      rawArgs: {},
      context: {
        source: 'agent',
        userId: 'user-1',
        projectId: 'proj-1',
      },
    });

    expect(captured.source).toBe('agent');
    expect(captured.userId).toBe('user-1');
    expect(captured.projectId).toBe('proj-1');
  });

  test('hooks — beforeToolCall + afterToolCall', async () => {
    const calls: string[] = [];
    const hooks: ToolCallHooks = {
      beforeToolCall: ({ toolName }) => {
        calls.push(`before:${toolName}`);
      },
      afterToolCall: ({ toolName, result, durationMs }) => {
        calls.push(`after:${toolName}:${result.ok}`);
        expect(durationMs).toBeGreaterThanOrEqual(0);
      },
    };

    const method = makeMethod({ handler: () => 'data' });
    await executeToolMethod(
      method,
      { toolName: 'my_tool', rawArgs: {}, context: { source: 'mcp' } },
      { hooks },
    );

    expect(calls).toEqual(['before:my_tool', 'after:my_tool:true']);
  });

  // The named public option types, checked by the COMPILER.
  //
  // This was a `test()` whose body built a `hooks` literal, never invoked it,
  // and asserted `expect(hooks).toBeDefined()` — the three inner assertions
  // could not run, and each was `expect([a,b,c,d]).toHaveLength(4)` on an array
  // the line itself constructed. Nothing about it was a runtime check. What
  // does the work is the annotation: if `BeforeToolCallOptions` stopped
  // carrying `endpoint`, `bun run check` fails here.
  const _namedOptionTypes: ToolCallHooks = {
    beforeToolCall: ({ toolName, args, context, endpoint }: BeforeToolCallOptions) =>
      void [toolName, args, context, endpoint],
    afterToolCall: ({
      toolName,
      args,
      result,
      durationMs,
      context,
      endpoint,
      error,
    }: AfterToolCallOptions) =>
      void [toolName, args, result, durationMs, context, endpoint, error],
    onToolError: ({ toolName, error, context, endpoint }: ToolErrorOptions) =>
      void [toolName, error, context, endpoint],
  };
  void _namedOptionTypes;

  test('beforeToolCall / afterToolCall receive the operation identity', async () => {
    let before: OperationIdentity | undefined;
    let after: OperationIdentity | undefined;
    const hooks: ToolCallHooks = {
      beforeToolCall: ({ endpoint }) => {
        before = endpoint;
      },
      afterToolCall: ({ endpoint }) => {
        after = endpoint;
      },
    };

    const method = makeMethod({ handler: () => 'data' });
    await executeToolMethod(
      method,
      { toolName: 'my_tool', rawArgs: {}, context: { source: 'mcp' } },
      { hooks },
    );

    // Same stable identity fields as the HTTP MethodDef — no toolName→identity map.
    expect(before?.serviceName).toBe('test');
    expect(after?.key).toBe('test');
    expect(after?.method).toBe('POST');
  });

  test('hooks called even on validation error', async () => {
    const afterResults: ToolResult[] = [];
    const hooks: ToolCallHooks = {
      afterToolCall: ({ result }) => {
        afterResults.push(result);
      },
    };

    const method = makeMethod({
      paramsSchema: z.object({ id: z.string() }),
      handler: () => 'ok',
    });

    await executeToolMethod(
      method,
      { toolName: 'test', rawArgs: { id: 123 }, context: { source: 'mcp' } },
      { hooks },
    );
    expect(afterResults.length).toBe(1);
    expect(afterResults[0]?.ok).toBe(false);
  });

  test('slices flat args — strict params + input schemas work', async () => {
    const method = makeMethod({
      paramsSchema: z.strictObject({ id: z.string() }),
      inputSchema: z.strictObject({ name: z.string() }),
      handler: (ctx) => ({ params: ctx.params, input: ctx.input }),
    });

    const result = await executeToolMethod(method, {
      toolName: 'test',
      rawArgs: { id: 'a', name: 'Max' },
      context: { source: 'mcp' },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data).toEqual({ params: { id: 'a' }, input: { name: 'Max' } });
    }
  });

  test('validates handler output — a mismatch is a server fault', async () => {
    const method = makeMethod({
      outputSchema: z.object({ id: z.string() }),
      handler: () => ({ id: 123 }),
    });
    const result = await executeToolMethod(method, {
      toolName: 'test',
      rawArgs: {},
      context: { source: 'mcp' },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('INTERNAL_SERVER_ERROR');
  });

  test('valid handler output passes outputSchema', async () => {
    const method = makeMethod({
      outputSchema: z.object({ id: z.string() }),
      handler: () => ({ id: 'ok' }),
    });
    const result = await executeToolMethod(method, {
      toolName: 'test',
      rawArgs: {},
      context: { source: 'mcp' },
    });
    expect(result.ok).toBe(true);
  });

  test('lifecycle.beforeHandle can reject the call before the handler', async () => {
    let handlerRan = false;
    const method = makeMethod({
      handler: () => {
        handlerRan = true;
        return 'ok';
      },
    });
    const result = await executeToolMethod(
      method,
      { toolName: 'test', rawArgs: {}, context: { source: 'mcp' } },
      {
        lifecycle: {
          beforeHandle: () => {
            throw new AppError('FORBIDDEN', { message: 'denied', status: 403 });
          },
        },
      },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('FORBIDDEN');
    expect(handlerRan).toBe(false);
  });

  test('lifecycle.afterHandle transforms the result', async () => {
    const method = makeMethod({ handler: () => ({ n: 1 }) });
    const result = await executeToolMethod(
      method,
      { toolName: 'test', rawArgs: {}, context: { source: 'mcp' } },
      {
        lifecycle: {
          afterHandle: (_ctx, data) => ({
            ...shaped(data, z.record(z.string(), z.unknown())),
            wrapped: true,
          }),
        },
      },
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data).toEqual({ n: 1, wrapped: true });
  });

  test('context cannot shadow params / input / source', async () => {
    let captured: Record<string, unknown> = {};
    const method = makeMethod({
      paramsSchema: z.object({ id: z.string() }),
      handler: (ctx) => {
        captured = { ...ctx };
        return 'ok';
      },
    });
    await executeToolMethod(method, {
      toolName: 'test',
      rawArgs: { id: 'real' },
      context: {
        source: 'agent',
        params: 'HIJACK',
        input: 'HIJACK',
      },
    });
    expect(captured.params).toEqual({ id: 'real' });
    expect(captured.source).toBe('agent');
  });
});
