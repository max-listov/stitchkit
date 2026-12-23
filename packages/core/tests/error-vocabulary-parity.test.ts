import { describe, expect, test } from 'bun:test';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
  createCli,
  createCliInvoker,
  defineCliCommand,
  defineCliResult,
} from '../src/entrypoints/cli';
import {
  AppError,
  defineContract,
  defineErrors,
  type ErrorCodeMapping,
} from '../src/entrypoints/contract';
import { createObservability, type RequestEvent } from '../src/entrypoints/observability';
import { createErrorHook, createHandler, implement } from '../src/entrypoints/server';
import {
  createToolInvoker,
  defineRuntimeTool,
  isAgentToolError,
  mountAgentTools,
} from '../src/entrypoints/tools';
import { mountAgent } from '../src/entrypoints/tools/agent';
import { createMcpHandler, mountMcp } from '../src/entrypoints/tools/mcp';
import { createToolkit } from '../src/entrypoints/tools/toolkit';
import { runCliStream } from '../src/tools/cli/stream';
import { shaped } from './support/narrow';

const notesContract = defineContract(
  { prefix: 'notes' },
  {
    create: {
      method: 'POST',
      path: '/',
      desc: 'Create a note',
      expose: ['HTTP', 'MCP', 'AGENT', 'CLI'] as const,
      tool: { name: 'notes_create' },
      input: z.strictObject({ text: z.string().min(1) }),
      output: z.object({ text: z.string() }),
    },
    get: {
      method: 'GET',
      path: '/:id',
      desc: 'Get a note',
      expose: ['HTTP', 'MCP', 'AGENT', 'CLI'] as const,
      tool: { name: 'notes_get' },
      params: z.strictObject({ id: z.string().min(1) }),
      output: z.object({ id: z.string() }),
    },
    crash: {
      method: 'POST',
      path: '/crash',
      desc: 'Throw an internal error',
      expose: ['HTTP', 'MCP', 'AGENT', 'CLI'] as const,
      tool: { name: 'notes_crash' },
      input: z.strictObject({ mode: z.enum(['raw', 'app', 'domain']) }),
      output: z.object({ ok: z.boolean() }),
    },
  },
);

const appVocabulary = defineErrors(
  {
    NOTE_LOCKED: { status: 423, message: 'Note is locked' },
    validation_error: { status: 400, message: 'Validation failed' },
    bad_request: { status: 400, message: 'Bad request' },
    forbidden: { status: 403, message: 'Forbidden' },
    not_found: { status: 404, message: 'Not found' },
    conflict: { status: 409, message: 'Conflict' },
    internal_error: { status: 500, message: 'Internal error' },
    presentation_error: { status: 500, message: 'Presentation error' },
  },
  {
    map: {
      VALIDATION_ERROR: 'validation_error',
      NOT_FOUND: 'not_found',
      UNKNOWN_OPERATION: 'not_found',
      INTERNAL_SERVER_ERROR: 'internal_error',
      REALTIME_CONTRACT_VIOLATION: 'internal_error',
      BAD_REQUEST: 'bad_request',
      FORBIDDEN: 'forbidden',
      CONFLICT: 'conflict',
      CLI_PRESENTATION_FAILED: 'presentation_error',
    },
  },
);

const notesService = implement(notesContract, {
  create: ({ input }) => ({ text: input.text }),
  get: ({ params }) => {
    if (params.id === 'missing') {
      throw new AppError('NOT_FOUND', { message: 'Missing note', status: 404 });
    }
    return { id: params.id };
  },
  crash: ({ input }) => {
    if (input.mode === 'raw') throw new Error('secret pg password leaked');
    if (input.mode === 'app') {
      throw new AppError('INTERNAL_SERVER_ERROR', {
        message: 'secret sql query failed',
        status: 500,
        details: { sql: 'SELECT * FROM secrets' },
        hint: 'check internal db',
      });
    }
    throw appVocabulary.errors.NOTE_LOCKED();
  },
});

async function callMcp(
  mcp: ReturnType<typeof createMcpHandler>,
  method: string,
  params: unknown,
  id: number,
): Promise<Record<string, unknown>> {
  const res = await mcp.fetch(
    new Request('http://x/mcp', {
      method: 'POST',
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        host: 'x',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    }),
  );
  const text = await res.text();
  const dataLine = text.split('\n').find((line) => line.startsWith('data: '));
  return shaped(
    JSON.parse(dataLine ? dataLine.slice(6) : text),
    z.record(z.string(), z.unknown()),
  );
}

describe('one error vocabulary across HTTP, MCP, AGENT and CLI', () => {
  test('customer reproduction: one validation refusal maps to validation_error on all 4 transports', async () => {
    const errors: ErrorCodeMapping = {
      codeMap: { VALIDATION_ERROR: 'validation_error' },
    };

    const http = createHandler({
      services: [notesService],
      hooks: {
        onError: createErrorHook({
          ...errors,
          render: (info) => ({
            ok: false,
            error: { code: info.code, message: info.message },
          }),
        }),
      },
    });
    const httpBody = shaped(
      await (
        await http(
          new Request('http://x/notes', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{"text":""}',
          }),
        )
      ).json(),
      z.looseObject({ error: z.looseObject({ code: z.string() }) }),
    );

    const agentInvoker = createToolInvoker([notesService], {
      transport: 'AGENT',
      toolSurface: true,
      access: { open: 'public' },
      errors,
    });
    const agentRes = await agentInvoker.invoke('notes_create', { text: '' });
    expect(agentRes.ok).toBe(false);

    const mcp = createMcpHandler({
      serverInfo: { name: 'parity', version: '0.0.0' },
      auth: () => ({}),
      access: { open: 'public' },
      services: [notesService],
      security: { allowedHosts: ['x'] },
      errors,
    });
    await callMcp(
      mcp,
      'initialize',
      {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'r', version: '1' },
      },
      1,
    );
    const mcpAnswer = shaped(
      await callMcp(
        mcp,
        'tools/call',
        { name: 'notes_create', arguments: { text: '' } },
        2,
      ),
      z.looseObject({
        result: z.looseObject({
          isError: z.boolean(),
          content: z.array(z.looseObject({ text: z.string() })),
        }),
      }),
    );
    await mcp.close();
    const mcpPayload = shaped(
      JSON.parse(mcpAnswer.result.content[0]?.text ?? '{}'),
      z.looseObject({ error: z.string(), retryable: z.boolean() }),
    );

    let cliStderr = '';
    let cliExit = -1;
    await createCli({
      name: 'notes',
      version: '0.0.0',
      services: [notesService],
      access: { open: 'public' },
      errors,
      argv: ['notes_create', '--text', '', '--json'],
      stdout: () => undefined,
      stderr: (chunk) => {
        cliStderr += chunk;
      },
      exit: (code) => {
        cliExit = code;
      },
    });
    const cliPayload = shaped(
      JSON.parse(cliStderr.trim()),
      z.looseObject({ error: z.string(), retryable: z.boolean() }),
    );

    expect(httpBody.error.code).toBe('validation_error');
    expect(!agentRes.ok ? agentRes.code : '').toBe('validation_error');
    expect(mcpPayload.error).toBe('validation_error');
    expect(mcpPayload.retryable).toBe(false);
    expect(cliPayload.error).toBe('validation_error');
    expect(cliPayload.retryable).toBe(false);
    expect(cliExit).toBe(1);
  });

  test('defineErrors vocabulary, domain passthrough, unmappedCode, and redact work identically across transports', async () => {
    const errors: ErrorCodeMapping = {
      vocabulary: appVocabulary,
      redact: { internal_error: 'Internal server error' },
    };

    // HTTP with redact
    const httpObserved: unknown[] = [];
    const http = createHandler({
      services: [notesService],
      hooks: {
        onError: createErrorHook({
          vocabulary: appVocabulary,
          redact: { internal_error: 'Internal server error' },
          onError: (raw) => {
            httpObserved.push(raw);
          },
          render: (info) => ({
            ok: false,
            error: {
              code: info.code,
              message: info.message,
              ...(info.details ? { details: info.details } : {}),
              ...(info.hint ? { hint: info.hint } : {}),
            },
          }),
        }),
      },
    });
    const httpCrash = shaped(
      await (
        await http(
          new Request('http://x/notes/crash', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{"mode":"app"}',
          }),
        )
      ).json(),
      z.looseObject({
        error: z.looseObject({
          code: z.string(),
          message: z.string(),
          details: z.unknown().optional(),
          hint: z.unknown().optional(),
        }),
      }),
    );
    expect(httpCrash.error).toEqual({
      code: 'internal_error',
      message: 'Internal server error',
    });
    expect(httpObserved).toHaveLength(1);
    expect(AppError.is(httpObserved[0]) && httpObserved[0].message).toBe(
      'secret sql query failed',
    );

    // AGENT mountAgentTools + audit preserves raw exception message
    const events: RequestEvent[] = [];
    const obs = createObservability({
      tools: {
        write: (event) => {
          events.push(event);
        },
      },
    });
    const agentTools = mountAgentTools([notesService], {
      access: { open: 'public' },
      errors,
      hooks: obs.toolCall,
    });
    let agentThrown: unknown;
    try {
      const crashTool = agentTools.notes_crash;
      if (!crashTool?.execute) throw new Error('notes_crash tool missing');
      await crashTool.execute({ mode: 'raw' }, { toolCallId: 'tc-1', messages: [] });
    } catch (err) {
      agentThrown = err;
    }
    expect(isAgentToolError(agentThrown)).toBe(true);
    if (isAgentToolError(agentThrown)) {
      expect(agentThrown.output).toEqual({
        error: 'internal_error',
        retryable: false,
        details: { message: 'Internal server error' },
      });
    }
    await obs.flush();
    expect(events[0]?.errorCode).toBe('internal_error');
    expect(events[0]?.errorMessage).toBe('secret pg password leaked');

    // Domain code passes through unchanged even when unmappedCode is set
    const unmappedInvoker = createToolInvoker([notesService], {
      transport: 'AGENT',
      access: { open: 'public' },
      errors: {
        codeMap: { NOT_FOUND: 'not_found' },
        unmappedCode: 'framework_fallback',
      },
    });
    const domainRes = await unmappedInvoker.invoke('notes_crash', { mode: 'domain' });
    expect(domainRes.ok).toBe(false);
    if (!domainRes.ok) expect(domainRes.code).toBe('NOTE_LOCKED');

    const unmappedValidation = await unmappedInvoker.invoke('notes_create', { text: '' });
    expect(unmappedValidation.ok).toBe(false);
    if (!unmappedValidation.ok)
      expect(unmappedValidation.code).toBe('framework_fallback');

    // UNKNOWN_OPERATION maps on invoke / invokeOrThrow
    const unknownInvoker = createToolInvoker([notesService], {
      transport: 'AGENT',
      access: { open: 'public' },
      errors: { vocabulary: appVocabulary },
    });
    let unknownErr: unknown;
    try {
      await unknownInvoker.invoke('does_not_exist', {});
    } catch (err) {
      unknownErr = err;
    }
    expect(AppError.is(unknownErr)).toBe(true);
    if (AppError.is(unknownErr)) {
      expect(unknownErr.code).toBe('not_found');
      expect(unknownErr.status).toBe(404);
    }

    // invokeOrThrow throws wire-coded AppError
    let notFoundErr: unknown;
    try {
      await unknownInvoker.invokeOrThrow('notes_get', { id: 'missing' });
    } catch (err) {
      notFoundErr = err;
    }
    expect(AppError.is(notFoundErr)).toBe(true);
    if (AppError.is(notFoundErr)) {
      expect(notFoundErr.code).toBe('not_found');
      expect(notFoundErr.status).toBe(404);
    }
  });

  test('CLI preserves default exit codes for mapped codes and honors wire-code exitCodes override', async () => {
    const errors: ErrorCodeMapping = { vocabulary: appVocabulary };

    // Default exit code 4 preserved for NOT_FOUND → not_found
    let stderrDefault = '';
    let exitDefault = -1;
    await createCli({
      name: 'notes',
      version: '0.0.0',
      services: [notesService],
      access: { open: 'public' },
      errors,
      argv: ['notes_get', '--id', 'missing', '--json'],
      stdout: () => undefined,
      stderr: (s) => {
        stderrDefault += s;
      },
      exit: (c) => {
        exitDefault = c;
      },
    });
    expect(JSON.parse(stderrDefault.trim())).toMatchObject({
      error: 'not_found',
      retryable: false,
    });
    expect(exitDefault).toBe(4);

    // Wire-code override in exitCodes wins over default
    let exitOverride = -1;
    await createCli({
      name: 'notes',
      version: '0.0.0',
      services: [notesService],
      access: { open: 'public' },
      errors,
      exitCodes: { not_found: 44 },
      argv: ['notes_get', '--id', 'missing', '--json'],
      stdout: () => undefined,
      stderr: () => undefined,
      exit: (c) => {
        exitOverride = c;
      },
    });
    expect(exitOverride).toBe(44);

    // CLI presentation failure maps both CLI_PRESENTATION_FAILED and details.cause
    let stderrPres = '';
    let exitPres = -1;
    await createCli({
      name: 'notes',
      version: '0.0.0',
      services: [notesService],
      access: { open: 'public' },
      errors: {
        vocabulary: appVocabulary,
        redact: { internal_error: 'Internal server error' },
      },
      commandSettings: {
        notes_create: {
          result: defineCliResult(notesContract.endpoints.create.output, {
            present: () => {
              throw new Error('presenter exploded');
            },
          }),
        },
      },
      argv: ['notes_create', '--text', 'hello', '--json'],
      stdout: () => undefined,
      stderr: (s) => {
        stderrPres += s;
      },
      exit: (c) => {
        exitPres = c;
      },
    });
    const presBody = shaped(
      JSON.parse(stderrPres.trim()),
      z.looseObject({
        error: z.string(),
        details: z.looseObject({
          cause: z.looseObject({
            error: z.string(),
            details: z.looseObject({ message: z.string() }),
          }),
        }),
      }),
    );
    expect(presBody.error).toBe('presentation_error');
    expect(presBody.details.cause.error).toBe('internal_error');
    expect(presBody.details.cause.details.message).toBe('Internal server error');
    expect(exitPres).toBe(8);

    // CLI invoker + runCliStream map malformed line (BAD_REQUEST) and unknown command (UNKNOWN_OPERATION)
    const invoker = await createCliInvoker({
      name: 'notes',
      services: [notesService],
      commands: [
        defineCliCommand({
          name: 'native_echo',
          description: 'Echo',
          input: z.strictObject({ text: z.string().min(1) }),
          output: z.object({ text: z.string() }),
          handler: ({ input }) => ({ text: input.text }),
        }),
      ],
      access: { open: 'public' },
      errors,
    });
    const nativeBad = await invoker.invoke('native_echo', { text: '' });
    expect(nativeBad.ok).toBe(false);
    expect(nativeBad.error?.code).toBe('validation_error');

    const streamAnswers: Array<{ error?: { code: string } }> = [];
    async function* lines() {
      yield 'not-json';
      yield JSON.stringify({ id: '2', command: 'missing_cmd', args: {} });
    }
    await runCliStream(invoker, lines(), (answer) => {
      streamAnswers.push(answer);
    });
    expect(streamAnswers[0]?.error?.code).toBe('bad_request');
    expect(streamAnswers[1]?.error?.code).toBe('not_found');
  });

  test('covers durability branch, inspectOnly, mountAgent, lazy tool_search, and createToolkit defaults', async () => {
    const errors: ErrorCodeMapping = { vocabulary: appVocabulary };

    // 1. mountAgentTools with durability factory
    const durableTools = mountAgentTools([notesService], {
      access: { open: 'public' },
      errors,
      durability: () => ({
        step: async (_key, run) => run(),
        sleep: async () => undefined,
        waitFor: async () => {
          throw new Error('unused in test');
        },
      }),
    });
    let durableErr: unknown;
    try {
      const tool = durableTools.notes_create;
      if (!tool?.execute) throw new Error('notes_create tool missing');
      await tool.execute({ text: '' }, { toolCallId: 'tc-durable', messages: [] });
    } catch (err) {
      durableErr = err;
    }
    expect(isAgentToolError(durableErr) && durableErr.output.error).toBe(
      'validation_error',
    );

    // 2. inspectOnly on AGENT & MCP & CLI
    const inspectAgent = mountAgentTools([notesService], {
      access: { inspect: true },
      errors,
    });
    let inspectErr: unknown;
    try {
      const tool = inspectAgent.notes_create;
      if (!tool?.execute) throw new Error('notes_create tool missing');
      await tool.execute({ text: 'hi' }, { toolCallId: 'tc-inspect', messages: [] });
    } catch (err) {
      inspectErr = err;
    }
    expect(isAgentToolError(inspectErr) && inspectErr.output.error).toBe('forbidden');

    // 3. mountAgent (AI SDK wrapper) forwards errors
    const aiTools = mountAgent([notesService], {
      access: { open: 'public' },
      errors,
    });
    let aiErr: unknown;
    try {
      const tool = aiTools.notes_create;
      if (!tool?.execute) throw new Error('notes_create tool missing');
      await tool.execute(
        { text: '' },
        {
          toolCallId: 'tc-ai',
          messages: [],
          context: undefined,
        },
      );
    } catch (err) {
      aiErr = err;
    }
    expect(isAgentToolError(aiErr) && aiErr.output.error).toBe('validation_error');

    // 4. createToolkit default errors + per-mount override
    const toolkit = createToolkit<Record<string, unknown>>({ errors });
    const toolkitTools = toolkit.mountAgentTools([notesService], {
      access: { open: 'public' },
    });
    let tkErr: unknown;
    try {
      const tool = toolkitTools.notes_create;
      if (!tool?.execute) throw new Error('notes_create tool missing');
      await tool.execute({ text: '' }, { toolCallId: 'tc-tk', messages: [] });
    } catch (err) {
      tkErr = err;
    }
    expect(isAgentToolError(tkErr) && tkErr.output.error).toBe('validation_error');

    // Override on mount wins over toolkit default
    const overriddenTools = toolkit.mountAgentTools([notesService], {
      access: { open: 'public' },
      errors: { codeMap: { VALIDATION_ERROR: 'custom_override' } },
    });
    let ovErr: unknown;
    try {
      const tool = overriddenTools.notes_create;
      if (!tool?.execute) throw new Error('notes_create tool missing');
      await tool.execute({ text: '' }, { toolCallId: 'tc-ov', messages: [] });
    } catch (err) {
      ovErr = err;
    }
    expect(isAgentToolError(ovErr) && ovErr.output.error).toBe('custom_override');

    // 5. MCP runtime tool & lazy discovery tool_search
    const runtimeEcho = defineRuntimeTool({
      name: 'runtime_echo',
      description: 'Echo',
      identity: { serviceName: 'notes', action: 'runtime_echo', method: 'POST' },
      input: z.strictObject({ text: z.string().min(1) }),
      output: z.object({ text: z.string() }),
      expose: ['MCP'],
      handler: ({ input }) => ({ text: input.text }),
    });
    const mcpWithRuntime = createMcpHandler({
      serverInfo: { name: 'rt', version: '0.0.0' },
      auth: () => ({}),
      access: { open: 'public' },
      services: [notesService],
      runtimeTools: [runtimeEcho],
      security: { allowedHosts: ['x'] },
      errors,
    });
    await callMcp(
      mcpWithRuntime,
      'initialize',
      {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'r', version: '1' },
      },
      1,
    );
    const rtAnswer = shaped(
      await callMcp(
        mcpWithRuntime,
        'tools/call',
        { name: 'runtime_echo', arguments: { text: '' } },
        2,
      ),
      z.looseObject({
        result: z.looseObject({ content: z.array(z.looseObject({ text: z.string() })) }),
      }),
    );
    await mcpWithRuntime.close();
    expect(JSON.parse(rtAnswer.result.content[0]?.text ?? '{}').error).toBe(
      'validation_error',
    );

    // 6. Stateful mountMcp with lazy discovery maps tool_search validation errors too
    const lazyServer = new McpServer({ name: 'lazy', version: '0.0.0' });
    mountMcp(lazyServer, [notesService], {
      access: { open: 'public' },
      discovery: { mode: 'lazy', initialTools: ['notes_get'] },
      errors,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: 'test', version: '0.0.0' });
    await lazyServer.connect(serverTransport);
    await mcpClient.connect(clientTransport);
    const searchBad = await mcpClient.callTool({
      name: 'tool_search',
      arguments: { query: '' },
    });
    const firstContent = Array.isArray(searchBad.content)
      ? searchBad.content[0]
      : undefined;
    expect(
      firstContent && 'text' in firstContent ? JSON.parse(firstContent.text).error : '',
    ).toBe('validation_error');
    await mcpClient.close();
    await lazyServer.close();
  });

  test('mixing vocabulary with codeMap or unmappedCode fails eagerly on every surface', async () => {
    // @ts-expect-error not what the type asks for: the test hands over exactly this
    const invalid: ErrorCodeMapping = {
      vocabulary: appVocabulary,
      codeMap: { NOT_FOUND: 'x' },
    };

    expect(() =>
      createErrorHook({
        ...invalid,
        render: (info) => info,
      }),
    ).toThrow('cannot be combined');
    expect(() =>
      createToolInvoker([notesService], {
        transport: 'AGENT',
        access: { open: 'public' },
        errors: invalid,
      }),
    ).toThrow('cannot be combined');
    expect(() =>
      mountAgentTools([notesService], {
        access: { open: 'public' },
        errors: invalid,
      }),
    ).toThrow('cannot be combined');
    expect(() =>
      mountAgent([notesService], {
        access: { open: 'public' },
        errors: invalid,
      }),
    ).toThrow('cannot be combined');
    expect(() =>
      mountMcp(new McpServer({ name: 't', version: '0.0.0' }), [notesService], {
        access: { open: 'public' },
        errors: invalid,
      }),
    ).toThrow('cannot be combined');
    expect(() =>
      createMcpHandler({
        serverInfo: { name: 't', version: '0.0.0' },
        auth: () => ({}),
        access: { open: 'public' },
        services: [notesService],
        errors: invalid,
      }),
    ).toThrow('cannot be combined');
    expect(() => createToolkit({ errors: invalid })).toThrow('cannot be combined');
    await expect(
      createCli({
        name: 'notes',
        version: '0.0.0',
        services: [notesService],
        access: { open: 'public' },
        errors: invalid,
        argv: ['--help'],
        stdout: () => undefined,
        stderr: () => undefined,
        exit: () => undefined,
      }),
    ).rejects.toThrow('cannot be combined');
    await expect(
      createCliInvoker({
        name: 'notes',
        services: [notesService],
        access: { open: 'public' },
        errors: invalid,
      }),
    ).rejects.toThrow('cannot be combined');

    // Empty-string wire codes in codeMap / unmappedCode are refused eagerly.
    expect(() =>
      createToolInvoker([notesService], {
        transport: 'AGENT',
        access: { open: 'public' },
        errors: { codeMap: { NOT_FOUND: '   ' } },
      }),
    ).toThrow(TypeError);
    expect(() =>
      createToolInvoker([notesService], {
        transport: 'AGENT',
        access: { open: 'public' },
        errors: { unmappedCode: '' },
      }),
    ).toThrow(TypeError);
  });

  test('regression: errors.redact preserves raw errorMessage and errorDetail in server-side tool audit while redacting wire output', async () => {
    const events: RequestEvent[] = [];
    const obs = createObservability({
      tools: {
        write: (event) => {
          events.push(event);
        },
      },
    });
    const invoker = createToolInvoker([notesService], {
      transport: 'AGENT',
      access: { open: 'public' },
      errors: {
        vocabulary: appVocabulary,
        redact: { internal_error: 'Internal server error' },
      },
    });

    const wireRes = await invoker.invoke(
      'notes_crash',
      { mode: 'app' },
      { hooks: obs.toolCall },
    );
    expect(wireRes.ok).toBe(false);
    if (!wireRes.ok) {
      expect(wireRes.code).toBe('internal_error');
      expect(wireRes.details).toEqual({ message: 'Internal server error' });
      expect(wireRes.hint).toBeUndefined();
    }

    await obs.flush();
    expect(events).toHaveLength(1);
    expect(events[0]?.errorCode).toBe('internal_error');
    expect(events[0]?.errorMessage).toBe('secret sql query failed');
    expect(events[0]?.errorDetail).toEqual({ sql: 'SELECT * FROM secrets' });
  });
});
