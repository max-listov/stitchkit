/*
 * A question that depends on the answer's own arguments.
 *
 * The declared list is fixed before any call exists, which is enough when the
 * questions belong to the OPERATION. It is not enough when they belong to the
 * ARGUMENTS — one model takes `aspect_ratio`, another `duration`, a third an
 * input image — and there the declared list can only be empty. The consuming
 * tool then carries an instruction in its description telling the model to
 * fetch the schema and not guess, which is a workaround for a mechanism the
 * protocol already has, and the transcript keeps a validation error where a
 * question belonged.
 *
 * Everything that makes the mechanism usable is unchanged: the state is signed,
 * bound to the principal, the operation and the argument digest, and counted
 * against `maxRounds`. One thing is added, because computing the questions
 * makes it necessary — see the plan-digest test below.
 */

import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  AppError,
  defineContract,
  type McpInputRequiredResolver,
  type RuntimeContext,
} from '../src/entrypoints/contract';
import { createImplement } from '../src/server/implement';
import type { ToolCallHooks } from '../src/tools/execute-hooks';
import { createMcpHandler } from '../src/tools/mcp/handler';
import { shaped } from './support/narrow';

const MODERN = '2026-07-28';
const KEY = '0123456789abcdef0123456789abcdef';

const ratioSchema = z.object({ aspectRatio: z.string() });
const durationSchema = z.object({ seconds: z.number() });

function call(
  args: Record<string, unknown>,
  options: { inputResponses?: Record<string, unknown>; requestState?: string } = {},
): Request {
  return new Request('http://localhost/mcp', {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      authorization: 'alpha',
      'content-type': 'application/json',
      'mcp-method': 'tools/call',
      'mcp-name': 'create_render',
      'mcp-protocol-version': MODERN,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'create_render',
        arguments: args,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': MODERN,
          'io.modelcontextprotocol/clientInfo': { name: 'dyn', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
        },
        ...(options.inputResponses !== undefined && {
          inputResponses: options.inputResponses,
        }),
        ...(options.requestState !== undefined && { requestState: options.requestState }),
      },
    }),
  });
}

async function body(response: Response): Promise<Record<string, unknown>> {
  return z
    .object({ result: z.record(z.string(), z.unknown()) })
    .parse(await response.json()).result;
}

/** The one question the host is being asked, by key. */
function asked(result: Record<string, unknown>): { key: string; message: string } {
  expect(result.resultType).toBe('input_required');
  const requests = z
    .record(
      z.string(),
      z.object({ params: z.object({ message: z.string() }).loose() }).loose(),
    )
    .parse(result.inputRequests);
  const entries = Object.entries(requests);
  expect(entries).toHaveLength(1);
  const [key, request] = entries[0] ?? ['', { params: { message: '' } }];
  return { key, message: request.params.message };
}

function handlerFor(
  resolve: McpInputRequiredResolver,
  maxRounds?: number,
  hooks?: { beforeHandle?: () => void } & ToolCallHooks,
) {
  const contract = defineContract(
    { prefix: 'render' },
    {
      create: {
        method: 'POST',
        path: '/',
        desc: 'Render with a model',
        expose: ['MCP'],
        input: z.object({ model: z.string(), quality: z.string().default('high') }),
        output: z.object({ model: z.string(), answered: z.array(z.string()) }),
        tool: { mcp: { inputRequired: resolve } },
      },
    },
  );
  const service = createImplement<RuntimeContext>()(contract, {
    create: (context) => ({
      model: context.input.model,
      answered: Object.keys(context.mcpInput ?? {}),
    }),
  });
  return createMcpHandler({
    serverInfo: { name: 'dyn', version: '1' },
    auth: () => ({ identity: 'alpha' }),
    context: (auth) => ({ identity: auth.identity }),
    services: [service],
    ...(hooks && { hooks }),
    access: hooks?.beforeHandle
      ? { gate: { beforeHandle: hooks.beforeHandle } }
      : { open: 'local-operator' },
    multiRound: {
      state: { key: KEY, principal: () => 'alpha' },
      ...(maxRounds !== undefined && { serving: { maxRounds } }),
    },
  });
}

/** The questions this model needs — the shape a consumer actually writes. */
const perModel = ({ input }: { input: unknown }) => {
  const model = shaped(input, z.looseObject({ model: z.string() })).model;
  if (model === 'image')
    return [{ key: 'ratio', message: 'Which aspect ratio?', schema: ratioSchema }];
  if (model === 'video')
    return [{ key: 'duration', message: 'How many seconds?', schema: durationSchema }];
  return [];
};

describe('elicitation rounds can be chosen from the arguments', () => {
  test('a different model is asked a different question', async () => {
    const handler = handlerFor(perModel);
    expect(asked(await body(await handler.fetch(call({ model: 'image' }))))).toEqual({
      key: 'ratio',
      message: 'Which aspect ratio?',
    });
    expect(asked(await body(await handler.fetch(call({ model: 'video' }))))).toEqual({
      key: 'duration',
      message: 'How many seconds?',
    });
  });

  test('an empty plan runs the call instead of asking anything', async () => {
    const handler = handlerFor(perModel);
    const result = await body(await handler.fetch(call({ model: 'text' })));
    expect(result.resultType).toBe('complete');
    expect(result.structuredContent).toEqual({ model: 'text', answered: [] });
  });

  test('the answer reaches the handler under its declared key', async () => {
    const handler = handlerFor(perModel);
    const first = await body(await handler.fetch(call({ model: 'image' })));
    const requestState = z.string().parse(first.requestState);
    const second = await body(
      await handler.fetch(
        call(
          { model: 'image' },
          {
            requestState,
            inputResponses: {
              ratio: { action: 'accept', content: { aspectRatio: '16:9' } },
            },
          },
        ),
      ),
    );
    expect(second.structuredContent).toEqual({ model: 'image', answered: ['ratio'] });
  });

  test('the resolver sees the parsed input, not the raw arguments', async () => {
    // It is given what the handler would be given, so a `.default()` or a
    // coercion is already applied — otherwise the resolver would be choosing
    // questions from a value nobody will run with.
    let seen: unknown;
    const handler = handlerFor((call) => {
      seen = call.input;
      return [];
    });
    await handler.fetch(call({ model: 'text' }));
    // `quality` was never sent. It is in the parsed value because the schema
    // declares a default, and choosing questions from the raw arguments would
    // mean choosing them from a value nobody will run with. The earlier version
    // of this test sent a payload where raw and parsed were identical, so it
    // passed either way — a mutation feeding the raw arguments stayed green.
    expect(seen).toEqual({ model: 'text', quality: 'high' });
  });

  test('a resolver that changes its mind between rounds is refused, not obeyed', async () => {
    // The dangerous case, and the reason the plan is fingerprinted into the
    // signed state. Arguments have not changed, the principal has not changed,
    // the round is in range — every check that existed still passes. Without
    // the plan digest the host would be asked round 1's question again under a
    // different key, and the user's answer would be accepted for a question
    // nobody asked.
    let answers = 0;
    const handler = handlerFor(() => {
      answers += 1;
      return answers === 1
        ? [{ key: 'ratio', message: 'Which aspect ratio?', schema: ratioSchema }]
        : [{ key: 'duration', message: 'How many seconds?', schema: durationSchema }];
    });
    const first = await body(await handler.fetch(call({ model: 'image' })));
    const requestState = z.string().parse(first.requestState);
    const second = await body(
      await handler.fetch(
        call(
          { model: 'image' },
          {
            requestState,
            inputResponses: {
              ratio: { action: 'accept', content: { aspectRatio: '16:9' } },
            },
          },
        ),
      ),
    );
    expect(JSON.stringify(second)).toContain('changed between rounds');
  });

  /**
   * A resolver that breaks the rules is the tool AUTHOR's bug, so the caller
   * gets the framework's safe refusal and the operator gets the cause — the
   * line ADR 0042 draws. Both halves are asserted: an error that is only safe
   * is an error nobody can fix.
   */
  async function refusedBy(handler: ReturnType<typeof handlerFor>): Promise<{
    wire: string;
    logged: string;
  }> {
    const lines: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void lines.push(args.map(String).join(' '));
    try {
      const response = await handler.fetch(call({ model: 'image' }));
      return { wire: JSON.stringify(await response.json()), logged: lines.join('\n') };
    } finally {
      console.error = original;
    }
  }

  test('a resolver returning more rounds than allowed is refused', async () => {
    const errors: unknown[] = [];
    const after: unknown[] = [];
    const { wire, logged } = await refusedBy(
      handlerFor(
        () => [
          { key: 'a', message: 'a?', schema: ratioSchema },
          { key: 'b', message: 'b?', schema: ratioSchema },
        ],
        1,
        {
          onToolError: ({ error }) => {
            errors.push(error);
          },
          afterToolCall: ({ error }) => {
            after.push(error);
          },
        },
      ),
    );
    expect(wire).toContain('INTERNAL_SERVER_ERROR');
    expect(wire).not.toContain('maxRounds');
    expect(logged).toBe('');
    expect(errors).toHaveLength(1);
    expect(String(errors[0])).toContain('exceeding maxRounds');
    expect(after).toEqual([undefined, ...errors]);
  });

  test('a resolver returning a duplicate key is refused', async () => {
    const errors: unknown[] = [];
    const after: unknown[] = [];
    const { wire, logged } = await refusedBy(
      handlerFor(
        () => [
          { key: 'same', message: 'first?', schema: ratioSchema },
          { key: 'same', message: 'second?', schema: ratioSchema },
        ],
        2,
        {
          onToolError: ({ error }) => {
            errors.push(error);
          },
          afterToolCall: ({ error }) => {
            after.push(error);
          },
        },
      ),
    );
    expect(wire).toContain('INTERNAL_SERVER_ERROR');
    expect(logged).toBe('');
    expect(errors).toHaveLength(1);
    expect(String(errors[0])).toContain('duplicate input key');
    expect(after).toEqual([undefined, ...errors]);
  });

  test('a resolver throw is observed once without repeating the operation or its gate', async () => {
    const cause = new Error('resolver-private-fixture');
    const errors: unknown[] = [];
    const after: unknown[] = [];
    let gates = 0;
    const { wire, logged } = await refusedBy(
      handlerFor(
        () => {
          throw cause;
        },
        1,
        {
          beforeHandle: () => {
            gates += 1;
          },
          onToolError: ({ error, context, endpoint, toolName }) => {
            errors.push(error);
            expect(context.source).toBe('mcp');
            expect(context.identity).toBe('alpha');
            expect(endpoint.serviceName).toBe('render');
            expect(toolName).toBe('create_render');
          },
          afterToolCall: ({ error, result }) => {
            after.push(error);
            if (error === undefined) expect(result).toMatchObject({ ok: true });
            else
              expect(result).toMatchObject({ ok: false, code: 'INTERNAL_SERVER_ERROR' });
          },
        },
      ),
    );
    expect(wire).toContain('INTERNAL_SERVER_ERROR');
    expect(wire).not.toContain(cause.message);
    expect(logged).toBe('');
    expect(errors).toEqual([cause]);
    expect(after).toEqual([undefined, cause]);
    expect(gates).toBe(1);
  });
});

/*
 * What a dynamic declaration costs, held to one pass.
 *
 * Resolving needs the parsed arguments, and the only thing that produces them
 * is the contract pipeline — which the round already runs, as the guard that
 * puts authorisation before a user is asked anything. The first version ran it
 * twice: once to resolve and once to guard. Nothing failed, which is the
 * problem — `lifecycle.beforeHandle` is where rate limits and quotas are
 * charged, and every elicitation round was charging them twice and writing two
 * `input-round` audit rows for one question asked.
 */
describe('what a dynamic declaration costs, exactly', () => {
  function counted(resolve: McpInputRequiredResolver) {
    const gates: number[] = [];
    const rows: number[] = [];
    const handler = handlerFor(resolve, undefined, {
      beforeHandle: () => void gates.push(1),
      afterToolCall: () => void rows.push(1),
    });
    return { handler, gates, rows };
  }

  test('a dynamic round charges the gate once, like a static one', async () => {
    const { handler, gates, rows } = counted(perModel);
    await handler.fetch(call({ model: 'image' }));
    expect(gates).toHaveLength(1);
    expect(rows).toHaveLength(1);
  });

  test('a call that needs no rounds pays the guard once and then runs — two, and that is the price', async () => {
    const { handler, gates } = counted(perModel);
    await handler.fetch(call({ model: 'text' }));
    // One guard, then the operation itself. The guard cannot be skipped: the
    // resolver is consumer code that may reach a network, and running it for a
    // caller the gate would refuse would make elicitation an unauthenticated
    // trigger. A static declaration pays one, because it needs no resolver.
    expect(gates).toHaveLength(2);
  });

  test('a static declaration on the same call still pays one', async () => {
    // The comparison that makes the number above a price rather than a bug.
    const gates: number[] = [];
    const staticContract = defineContract(
      { prefix: 'render' },
      {
        create: {
          method: 'POST',
          path: '/',
          desc: 'Render with a model',
          expose: ['MCP'],
          input: z.object({ model: z.string() }),
          output: z.object({ model: z.string() }),
        },
      },
    );
    const handler = createMcpHandler({
      serverInfo: { name: 'dyn', version: '1' },
      auth: () => ({ identity: 'alpha' }),
      services: [
        createImplement<RuntimeContext>()(staticContract, {
          create: (context) => ({ model: context.input.model }),
        }),
      ],
      access: { gate: { beforeHandle: () => void gates.push(1) } },
      multiRound: { state: { key: KEY, principal: () => 'alpha' } },
    });
    await handler.fetch(call({ model: 'text' }));
    expect(gates).toHaveLength(1);
  });

  test('a refusing gate still refuses, and the resolver never runs behind it', async () => {
    let resolved = 0;
    const handler = handlerFor(
      (input) => {
        resolved += 1;
        return perModel(input);
      },
      undefined,
      {
        beforeHandle: () => {
          throw new AppError('FORBIDDEN', { message: 'no', status: 403 });
        },
      },
    );
    const result = await body(await handler.fetch(call({ model: 'image' })));
    expect(JSON.stringify(result)).toContain('FORBIDDEN');
    // The guard runs inside the same pass that would have produced the parsed
    // value, so a refusal happens before the resolver is reached.
    expect(resolved).toBe(0);
  });
});
