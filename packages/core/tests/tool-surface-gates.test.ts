import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { type CliConfig, createCliInvoker } from '../src/entrypoints/cli';
import { AppError, defineContract, withToolView } from '../src/entrypoints/contract';
import { createErrorHook, createHandler, implement } from '../src/entrypoints/server';
import {
  assertToolSurface,
  checkToolSurface,
  computeToolSurfaceRatchet,
  formatToolSurfaceReport,
  type ToolSurfaceCheckConfig,
  ToolSurfaceError,
  ToolSurfaceFindingSchema,
  writeToolSurfaceBaseline,
} from '../src/entrypoints/testing';
import { createToolInvoker, defineRuntimeTool } from '../src/entrypoints/tools';
import { createMcpHandler } from '../src/entrypoints/tools/mcp';
import { shaped } from './support/narrow';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'stitchkit-surface-gates-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const NoteSchema = z.object({
  id: z.string(),
  title: z.string(),
  internalSecret: z.string().optional(),
});

const NoteViewSchema = z.object({
  id: z.string(),
  title: z.string(),
});

const RecursiveNodeSchema: z.ZodType<{ label: string; child?: { label: string } }> =
  z.lazy(() =>
    z.object({
      label: z.string(),
      child: RecursiveNodeSchema.optional(),
    }),
  );

async function buildCleanFixture() {
  const contract = defineContract(
    { prefix: '/notes' },
    {
      list: {
        method: 'GET',
        path: '/',
        desc: 'List notes via list__note.',
        expose: ['HTTP', 'MCP', 'AGENT', 'CLI'] as const,
        input: z.object({ tag: z.string().optional() }),
        output: z.object({
          items: z.array(NoteSchema),
          nextCursor: z.string().nullable().optional(),
        }),
      },
      get: withToolView(
        {
          method: 'GET',
          path: '/:id',
          desc: 'Read one note via get__note.',
          expose: ['HTTP', 'MCP', 'AGENT', 'CLI'] as const,
          params: z.object({ id: z.string().min(1) }),
          output: NoteSchema,
        },
        {
          output: NoteViewSchema,
          project: (full) => ({ id: full.id, title: full.title }),
        },
      ),
      mutateViaGet: {
        method: 'GET',
        path: '/legacy-touch',
        desc: 'Mutating GET marked with effect write.',
        effect: 'write' as const,
        expose: ['HTTP', 'MCP', 'AGENT', 'CLI'] as const,
        output: z.object({ touched: z.boolean() }),
      },
      debtGet: {
        method: 'GET',
        path: '/legacy-debt',
        desc: 'Tracked mutating GET debt.',
        expose: ['HTTP', 'MCP', 'AGENT', 'CLI'] as const,
        tool: { annotations: { readOnlyHint: false } },
        output: z.object({ ok: z.boolean() }),
      },
      create: {
        method: 'POST',
        path: '/',
        desc: 'Create a note via create__note.',
        expose: ['HTTP', 'MCP', 'AGENT', 'CLI'] as const,
        input: z.object({
          title: z.string().min(3),
          tree: RecursiveNodeSchema.optional(),
        }),
        output: NoteSchema,
        tool: { inputRecursionDepth: 2 },
      },
    },
  );

  const service = implement(contract, {
    list: ({ input }) => ({
      items: [{ id: 'n1', title: input.tag ? `tag:${input.tag}` : 'hello' }],
      nextCursor: null,
    }),
    get: ({ params }) => {
      if (params.id === 'locked') {
        throw new AppError('CONFLICT', {
          status: 409,
          message: 'Note is locked for edits',
        });
      }
      return { id: params.id, title: 'Hello', internalSecret: 'hidden-from-tools' };
    },
    mutateViaGet: () => ({ touched: true }),
    debtGet: () => ({ ok: true }),
    create: ({ input }) => ({ id: 'n2', title: input.title }),
  });

  const runtimeTool = defineRuntimeTool({
    name: 'notes_ping',
    description: 'Runtime ping via notes_ping.',
    identity: { serviceName: 'notes', action: 'ping', method: 'POST' },
    input: z.object({ echo: z.string() }),
    output: z.object({ echo: z.string() }),
    expose: ['MCP', 'AGENT', 'CLI'],
    handler: ({ input }) => ({ echo: input.echo }),
  });

  const errors = {
    codeMap: {
      CONFLICT: 'note_locked',
      VALIDATION_ERROR: 'invalid_input',
    },
  };

  const handler = createHandler({
    services: [service],
    hooks: {
      onError: createErrorHook({
        ...errors,
        render: (info) => ({ error: { code: info.code, message: info.message } }),
      }),
    },
  });

  const mcpHandler = createMcpHandler({
    serverInfo: { name: 'notes-mcp', version: '1.0.0' },
    services: [service],
    runtimeTools: [runtimeTool],
    access: { open: 'public' },
    auth: () => ({ userId: 'u1' }),
    errors,
  });

  const agentInvoker = createToolInvoker([service], {
    transport: 'AGENT',
    access: { open: 'public' },
    toolSurface: true,
    errors,
  });

  const cliConfig = {
    name: 'notes-cli',
    version: '1.0.0',
    services: [service],
    runtimeTools: [runtimeTool],
    access: { open: 'public' as const },
    errors,
  };

  const cliInvoker = await createCliInvoker(cliConfig);

  return {
    service,
    runtimeTool,
    handler,
    mcpHandler,
    agentInvoker,
    cliConfig,
    cliInvoker,
  };
}

describe('checkToolSurface / assertToolSurface', () => {
  test('all 7 checks pass on a clean surface including toolView, recursive depth, custom errors, and round-trip baseline (0644)', async () => {
    const dir = makeTempDir();
    const docsDir = join(dir, 'prompts');
    mkdirSync(docsDir, { recursive: true });
    writeFileSync(
      join(docsDir, 'agent.md'),
      'Use list__note, get__note, create__note, and notes_ping. Never touch snake_case_example.\n',
    );

    const fixture = await buildCleanFixture();
    const baselinePath = join(dir, 'ratchet.json');
    const snapshot = computeToolSurfaceRatchet({
      services: [fixture.service],
      runtimeTools: [fixture.runtimeTool],
    });
    await writeToolSurfaceBaseline(baselinePath, snapshot.baseline);
    expect(statSync(baselinePath).mode & 0o777).toBe(0o644);

    try {
      const report = await assertToolSurface({
        services: [fixture.service],
        runtimeTools: [fixture.runtimeTool],
        getReads: {
          registry: {
            reads: ['/notes.list', '/notes.get'],
            debts: { '/notes.debtGet': 'Legacy endpoint kept for replay compatibility' },
          },
        },
        cliCallable: { config: fixture.cliConfig },
        transportParity: {
          http: { handler: fixture.handler },
          mcp: { handler: fixture.mcpHandler },
          agent: { invoker: fixture.agentInvoker },
          cli: { invoker: fixture.cliInvoker },
          cases: [
            {
              name: 'get note with toolView projection',
              service: '/notes',
              action: 'get',
              params: { id: 'n1' },
              expect: 'ok',
            },
            {
              name: 'mapped custom error across all 4 transports',
              service: '/notes',
              action: 'get',
              params: { id: 'locked' },
              expect: 'app_error',
              expectedCode: 'note_locked',
              expectedMessage: 'Note is locked for edits',
            },
            {
              name: 'validation error across all 4 transports',
              service: '/notes',
              action: 'create',
              args: { title: 'x' },
              expect: 'validation_error',
              expectedCode: 'invalid_input',
            },
          ],
        },
        deadReferences: {
          cwd: dir,
          globs: ['prompts/**/*.md'],
          ignore: { snake_case_example: 'Documentation placeholder, not a tool' },
        },
        schemaRatchet: {
          baseline: { path: baselinePath },
          updateCommand: 'bun scripts/update-ratchet.ts',
        },
      });

      expect(report.ok).toBe(true);
      expect(report.findings).toEqual([]);
      expect(report.checks.getReads.status).toBe('pass');
      expect(report.checks.cliCallable.status).toBe('pass');
      expect(report.checks.noRefs.status).toBe('pass');
      expect(report.checks.outputJsonSchema.status).toBe('pass');
      expect(report.checks.transportParity.status).toBe('pass');
      expect(report.checks.deadReferences.status).toBe('pass');
      expect(report.checks.schemaRatchet.status).toBe('pass');
    } finally {
      await fixture.mcpHandler.close();
    }
  });

  test('planted failure: getReads catches unaudited GET, stale entries, empty debt reason, and effect write overlap', async () => {
    const fixture = await buildCleanFixture();
    try {
      const report = await checkToolSurface({
        services: [fixture.service],
        noRefs: false,
        outputJsonSchema: false,
        getReads: {
          registry: {
            reads: ['/notes.list', '/notes.mutateViaGet', '/notes.deletedOp'],
            debts: { '/notes.debtGet': '   ' },
          },
        },
      });
      expect(report.ok).toBe(false);
      expect(report.checks.getReads.status).toBe('fail');
      const messages = report.checks.getReads.findings
        .map((item) => item.message)
        .join('\n');
      expect(messages).toContain('/notes.get');
      expect(messages).toContain('/notes.mutateViaGet');
      expect(messages).toContain('/notes.deletedOp');
      expect(messages).toContain('non-empty reason');
    } finally {
      await fixture.mcpHandler.close();
    }
  });

  test('planted failure: cliCallable catches [unavailable] command shadowing framework/global option and startup throws', async () => {
    const badContract = defineContract(
      { prefix: '/bad' },
      {
        run: {
          method: 'POST',
          path: '/run',
          desc: 'Shadows --json framework flag.',
          expose: ['CLI'] as const,
          input: z.object({ json: z.string() }),
          output: z.object({ ok: z.boolean() }),
        },
      },
    );
    const badService = implement(badContract, { run: () => ({ ok: true }) });

    const badRuntime = defineRuntimeTool({
      name: 'bad_runtime',
      description: 'Shadows application global option --profile.',
      identity: { serviceName: 'bad', action: 'runtime', method: 'POST' },
      input: z.object({ profile: z.string() }),
      output: z.object({ ok: z.boolean() }),
      expose: ['CLI'],
      handler: () => ({ ok: true }),
    });

    const contractReport = await checkToolSurface({
      services: [badService],
      noRefs: false,
      outputJsonSchema: false,
      cliCallable: {
        config: {
          name: 'bad-cli',
          version: '1.0.0',
          services: [badService],
          access: { open: 'public' },
        },
      },
    });
    expect(contractReport.ok).toBe(false);
    expect(contractReport.checks.cliCallable.status).toBe('fail');
    expect(contractReport.checks.cliCallable.findings[0]?.message).toContain(
      'reserved option',
    );

    const runtimeReport = await checkToolSurface({
      services: [],
      runtimeTools: [badRuntime],
      noRefs: false,
      outputJsonSchema: false,
      cliCallable: {
        config: {
          name: 'bad-cli',
          version: '1.0.0',
          globalOptions: z.object({ profile: z.string().optional() }),
          runtimeTools: [badRuntime],
          access: { open: 'public' },
        },
      },
    });
    expect(runtimeReport.ok).toBe(false);
    expect(runtimeReport.checks.cliCallable.status).toBe('fail');
    expect(runtimeReport.checks.cliCallable.findings[0]?.message).toContain(
      '[unavailable]',
    );
  });

  test('planted failure: noRefs catches recursive $ref/$defs on default and named mcpSurfaces', async () => {
    const refContract = defineContract(
      { prefix: '/trees' },
      {
        save: {
          method: 'POST',
          path: '/',
          desc: 'Recursive input without inputRecursionDepth.',
          expose: ['MCP', 'AGENT'] as const,
          input: z.object({ root: RecursiveNodeSchema }),
          output: z.object({ ok: z.boolean() }),
        },
      },
    );
    const refService = implement(refContract, { save: () => ({ ok: true }) });

    const report = await checkToolSurface({
      services: [refService],
      outputJsonSchema: false,
      mcpSurfaces: { admin: { services: [refService] } },
    });
    expect(report.ok).toBe(false);
    expect(report.checks.noRefs.status).toBe('fail');
    expect(
      report.checks.noRefs.findings.some(
        (item) => item.subject === 'MCP:admin:save__tree',
      ),
    ).toBe(true);
    expect(
      report.checks.noRefs.findings.some((item) => item.subject === 'AGENT:save__tree'),
    ).toBe(true);

    // Setting noRefs: false skips the check cleanly even when $ref/$defs exist.
    const skipped = await checkToolSurface({
      services: [refService],
      noRefs: false,
      outputJsonSchema: false,
    });
    expect(skipped.ok).toBe(true);
    expect(skipped.checks.noRefs.status).toBe('skipped');
  });

  test('planted failure: outputJsonSchema catches unrepresentable z.date() in output and toolView.output', async () => {
    const dateContract = defineContract(
      { prefix: '/events' },
      {
        get: withToolView(
          {
            method: 'GET',
            path: '/',
            desc: 'Returns raw Date.',
            output: z.object({ at: z.date() }),
          },
          { output: z.object({ at: z.date() }) },
        ),
      },
    );
    const dateService = implement(dateContract, { get: () => ({ at: new Date() }) });

    const report = await checkToolSurface({
      services: [dateService],
      noRefs: false,
    });
    expect(report.ok).toBe(false);
    expect(report.checks.outputJsonSchema.status).toBe('fail');
    expect(report.checks.outputJsonSchema.findings.map((item) => item.subject)).toEqual([
      '/events.get.output',
      '/events.get.toolView.output',
    ]);

    // Setting outputJsonSchema: false skips the check cleanly even when z.date() exists.
    const skipped = await checkToolSurface({
      services: [dateService],
      noRefs: false,
      outputJsonSchema: false,
    });
    expect(skipped.ok).toBe(true);
    expect(skipped.checks.outputJsonSchema.status).toBe('skipped');
  });

  test('planted failure: transportParity catches diverging data and error codes across transports', async () => {
    const fixture = await buildCleanFixture();
    const unmappedAgent = createToolInvoker([fixture.service], {
      transport: 'AGENT',
      access: { open: 'public' },
      toolSurface: true,
    });
    const divergingCli = {
      invoke: async () => ({
        ok: true,
        exitCode: 0,
        data: { id: 'n1', title: 'DRIFTED' },
      }),
    };
    const divergingMcp = {
      fetch: async (req: Request) => {
        const body = shaped(
          await req.json(),
          z.looseObject({ id: z.number().optional(), method: z.string().optional() }),
        );
        if (body.method === 'initialize') {
          return new Response(
            JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { capabilities: {} } }),
            { headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({ id: 'n1', title: 'MCP_DRIFTED' }),
                },
              ],
            },
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      },
    };

    try {
      const report = await checkToolSurface({
        services: [fixture.service],
        noRefs: false,
        outputJsonSchema: false,
        transportParity: {
          http: { handler: fixture.handler },
          mcp: { handler: divergingMcp },
          agent: { invoker: unmappedAgent },
          cli: { invoker: divergingCli },
          cases: [
            {
              name: 'data drift',
              service: '/notes',
              action: 'get',
              params: { id: 'n1' },
              expect: 'ok',
              transports: ['HTTP', 'CLI'],
            },
            {
              name: 'mcp data drift',
              service: '/notes',
              action: 'get',
              params: { id: 'n1' },
              expect: 'ok',
              transports: ['HTTP', 'MCP'],
            },
            {
              name: 'error code drift',
              service: '/notes',
              action: 'get',
              params: { id: 'locked' },
              expect: 'app_error',
              transports: ['HTTP', 'AGENT'],
            },
          ],
        },
      });
      expect(report.ok).toBe(false);
      expect(report.checks.transportParity.status).toBe('fail');
      const messages = report.checks.transportParity.findings
        .map((item) => item.message)
        .join('\n');
      expect(messages).toContain('DRIFTED');
      expect(messages).toContain('MCP_DRIFTED');
      expect(messages).toContain('Error code mismatch');
    } finally {
      await fixture.mcpHandler.close();
    }
  });

  test('planted failure: deadReferences catches unknown tool, zero-file glob, unused ignore, and ignore colliding with real tool', async () => {
    const dir = makeTempDir();
    const fixture = await buildCleanFixture();

    try {
      const report = await checkToolSurface({
        services: [fixture.service],
        runtimeTools: [fixture.runtimeTool],
        noRefs: false,
        outputJsonSchema: false,
        deadReferences: {
          cwd: dir,
          globs: ['does-not-exist/**/*.md'],
          sources: { 'help.txt': 'Call notes_ghost_tool to fail.' },
          ignore: {
            list__note: 'Became a real tool',
            never_seen_word: 'Stale unused ignore',
          },
        },
      });
      expect(report.ok).toBe(false);
      expect(report.checks.deadReferences.status).toBe('fail');
      const messages = report.checks.deadReferences.findings
        .map((item) => item.message)
        .join('\n');
      expect(messages).toContain('matched 0 files');
      expect(messages).toContain('notes_ghost_tool');
      expect(messages).toContain('list__note');
      expect(messages).toContain('never_seen_word');
    } finally {
      await fixture.mcpHandler.close();
    }
  });

  test('planted failure: schemaRatchet enforces bidirectional equality, excludes nesting-opened paths, and checks bare arrays + list_* envelopes', async () => {
    const badContract = defineContract(
      { prefix: '/items' },
      {
        listItems: {
          method: 'GET',
          path: '/',
          desc: 'Bare array violation.',
          expose: ['MCP', 'AGENT'] as const,
          input: z.object({
            untypedField: z.unknown(),
            deep: z.object({ a: z.object({ b: z.object({ c: z.string() }) }) }),
          }),
          output: z.array(z.string()),
        },
        custom_list: {
          method: 'GET',
          path: '/custom',
          desc: 'List op missing items array.',
          expose: ['MCP', 'AGENT'] as const,
          output: z.object({ rows: z.array(z.string()) }),
        },
      },
    );
    const badService = implement(badContract, {
      listItems: () => ['a'],
      custom_list: () => ({ rows: ['a'] }),
    });

    const computed = computeToolSurfaceRatchet({
      services: [badService],
      agentProjection: { inputNestingDepth: 2 },
      mcpProjection: { inputNestingDepth: 2 },
    });
    expect(computed.baseline.untypedProperties).toEqual([
      'list_items__item.untypedField',
    ]);
    expect(computed.baseline.envelopeViolations).toEqual([
      '/items.custom_list: list operation must return an object envelope with an array "items" property',
      '/items.listItems: root output must be an object envelope, not a bare array',
    ]);

    let caught: unknown;
    try {
      await assertToolSurface({
        services: [badService],
        noRefs: false,
        outputJsonSchema: false,
        agentProjection: { inputNestingDepth: 2 },
        mcpProjection: { inputNestingDepth: 2 },
        schemaRatchet: {
          baseline: {
            agentSchemaBytes: computed.baseline.agentSchemaBytes + 10,
            untypedProperties: [...computed.baseline.untypedProperties, 'stale.prop'],
            envelopeViolations: [],
          },
          updateCommand: 'bun run ratchet:update',
        },
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ToolSurfaceError);
    const message = caught instanceof ToolSurfaceError ? caught.message : '';
    expect(message).toContain('shrank');
    expect(message).toContain('bun run ratchet:update');
    expect(message).toContain('removed: stale.prop');
    expect(message).toContain('added:');
  });

  test('honors runtime GET effect, app_error message parity, per-glob zero-file refusal, and all config overrides', async () => {
    const dir = makeTempDir();
    const docsDir = join(dir, 'prompts');
    mkdirSync(docsDir, { recursive: true });
    writeFileSync(join(docsDir, 'guide.md'), 'Use notes_ping.\n');

    // 1. Runtime GET tool with identity.effect === 'write' is respected by getReads.
    const writeGetRuntime = defineRuntimeTool({
      name: 'notes_mutate_get',
      description: 'Runtime GET with explicit effect write.',
      identity: {
        serviceName: 'notes',
        action: 'mutateGet',
        method: 'GET',
        effect: 'write',
      },
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
      expose: ['MCP', 'AGENT'],
      handler: () => ({ ok: true }),
    });
    const rtWriteOk = await checkToolSurface({
      services: [],
      runtimeTools: [writeGetRuntime],
      noRefs: false,
      outputJsonSchema: false,
      getReads: { registry: { reads: [] } },
    });
    expect(rtWriteOk.ok).toBe(true);

    const rtWriteOverlap = await checkToolSurface({
      services: [],
      runtimeTools: [writeGetRuntime],
      noRefs: false,
      outputJsonSchema: false,
      getReads: { registry: { reads: ['notes.mutateGet'] } },
    });
    expect(rtWriteOverlap.ok).toBe(false);
    expect(rtWriteOverlap.checks.getReads.findings[0]?.message).toContain(
      'notes.mutateGet',
    );

    // 2. transportParity catches empty/missing app_error message against expectedMessage and peers.
    const fixture = await buildCleanFixture();
    try {
      const emptyMsgCli = {
        invoke: async () => ({
          ok: false,
          exitCode: 1,
          code: 'note_locked',
          message: '',
        }),
      };
      const parityReport = await checkToolSurface({
        services: [fixture.service],
        noRefs: false,
        outputJsonSchema: false,
        transportParity: {
          http: { handler: fixture.handler },
          cli: { invoker: emptyMsgCli },
          cases: [
            {
              name: 'missing message drift',
              service: '/notes',
              action: 'get',
              params: { id: 'locked' },
              expect: 'app_error',
              expectedCode: 'note_locked',
              expectedMessage: 'Note is locked for edits',
              transports: ['HTTP', 'CLI'],
            },
          ],
        },
      });
      expect(parityReport.ok).toBe(false);
      expect(
        parityReport.checks.transportParity.findings
          .map((item) => item.message)
          .join('\n'),
      ).toContain('message');

      // 3. deadReferences: per-glob zero-file refusal, extraKnownTools, includeDescriptions, preprocess, tokenPattern.
      const perGlobReport = await checkToolSurface({
        services: [fixture.service],
        runtimeTools: [fixture.runtimeTool],
        noRefs: false,
        outputJsonSchema: false,
        deadReferences: {
          cwd: dir,
          globs: ['prompts/**/*.md', 'missing/**/*.md'],
        },
      });
      expect(perGlobReport.ok).toBe(false);
      expect(perGlobReport.checks.deadReferences.findings[0]?.message).toContain(
        'missing/**/*.md',
      );

      const deadDescContract = defineContract(
        { prefix: '/desc' },
        {
          ping: {
            method: 'POST',
            path: '/',
            desc: 'Mentions nonexistent_desc_tool in description.',
            expose: ['MCP', 'AGENT'] as const,
            output: z.object({ ok: z.boolean() }),
          },
        },
      );
      const deadDescService = implement(deadDescContract, { ping: () => ({ ok: true }) });

      const descChecked = await checkToolSurface({
        services: [deadDescService],
        noRefs: false,
        outputJsonSchema: false,
        deadReferences: { includeDescriptions: true },
      });
      expect(descChecked.ok).toBe(false);

      const descSkippedAndExtras = await checkToolSurface({
        services: [deadDescService],
        noRefs: false,
        outputJsonSchema: false,
        deadReferences: {
          includeDescriptions: false,
          extraKnownTools: ['custom_native_cmd'],
          preprocess: (text) => text.replaceAll('stripped_placeholder_ref', ''),
          sources: {
            'doc.md': 'Run custom_native_cmd and ignore stripped_placeholder_ref.',
          },
        },
      });
      expect(descSkippedAndExtras.ok).toBe(true);

      const customPatternReport = await checkToolSurface({
        services: [deadDescService],
        noRefs: false,
        outputJsonSchema: false,
        deadReferences: {
          includeDescriptions: false,
          tokenPattern: /\btool:[a-z0-9_]+\b/g,
          sources: { 'custom.md': 'Calls tool:ghost_cmd.' },
        },
      });
      expect(customPatternReport.ok).toBe(false);
      expect(customPatternReport.checks.deadReferences.findings[0]?.message).toContain(
        'tool:ghost_cmd',
      );
    } finally {
      await fixture.mcpHandler.close();
    }

    // 4. cliCallable.globals passes raw global options parsed through config.globalOptions.
    const gatedContract = defineContract(
      { prefix: '/gated' },
      {
        ping: {
          method: 'GET',
          path: '/',
          desc: 'Ping gated tenant.',
          expose: ['CLI'] as const,
          output: z.object({ ok: z.boolean() }),
        },
      },
    );
    const gatedService = implement(gatedContract, { ping: () => ({ ok: true }) });
    const cliWithRequiredGlobal = {
      name: 'gated-cli',
      version: '1.0.0',
      globalOptions: z.object({ tenant: z.string().min(1) }),
      services: () => [gatedService],
      access: { open: 'public' as const },
    };
    const missingGlobals = await checkToolSurface({
      services: [gatedService],
      noRefs: false,
      outputJsonSchema: false,
      cliCallable: { config: cliWithRequiredGlobal },
    });
    expect(missingGlobals.ok).toBe(false);
    const withGlobals = await checkToolSurface({
      services: [gatedService],
      noRefs: false,
      outputJsonSchema: false,
      cliCallable: { config: cliWithRequiredGlobal, globals: { tenant: 'acme' } },
    });
    expect(withGlobals.ok).toBe(true);

    // 5. schemaRatchet.allowUntyped, schemaRatchet.isListOperation, and ToolSurfaceProjectionOptions
    //    (extend, flattenUnionInput, inputRecursionDepth) + mcpProjection / agentProjection.
    const projContract = defineContract(
      { prefix: '/proj' },
      {
        listRecords: {
          method: 'POST',
          path: '/',
          desc: 'Union and recursive input with untyped field.',
          expose: ['MCP', 'AGENT'] as const,
          input: z.discriminatedUnion('kind', [
            z.object({
              kind: z.literal('a'),
              extra: z.unknown(),
              tree: RecursiveNodeSchema.optional(),
            }),
            z.object({
              kind: z.literal('b'),
              count: z.number(),
            }),
          ]),
          output: z.object({ rows: z.array(z.string()) }),
        },
      },
    );
    const projService = implement(projContract, { listRecords: () => ({ rows: ['x'] }) });
    const projection = {
      extend: {
        schema: { workspaceId: z.string() },
        resolve: () => ({}),
      },
      flattenUnionInput: true,
      inputRecursionDepth: 2,
    };

    // Without inputRecursionDepth, noRefs fails; with agentProjection + mcpProjection it passes.
    const withoutDepth = await checkToolSurface({
      services: [projService],
      outputJsonSchema: false,
    });
    expect(withoutDepth.ok).toBe(false);
    expect(withoutDepth.checks.noRefs.status).toBe('fail');

    const baseRatchet = computeToolSurfaceRatchet({
      services: [projService],
      agentProjection: { inputRecursionDepth: 2 },
      mcpProjection: { inputRecursionDepth: 2 },
    });
    const extendOnlyRatchet = computeToolSurfaceRatchet({
      services: [projService],
      agentProjection: { inputRecursionDepth: 2, extend: projection.extend },
      mcpProjection: { inputRecursionDepth: 2, extend: projection.extend },
    });
    const flattenOnlyRatchet = computeToolSurfaceRatchet({
      services: [projService],
      agentProjection: { inputRecursionDepth: 2, flattenUnionInput: true },
      mcpProjection: { inputRecursionDepth: 2, flattenUnionInput: true },
    });
    expect(extendOnlyRatchet.baseline.agentSchemaBytes).toBeGreaterThan(
      baseRatchet.baseline.agentSchemaBytes,
    );
    expect(flattenOnlyRatchet.baseline.agentSchemaBytes).not.toBe(
      baseRatchet.baseline.agentSchemaBytes,
    );
    const projectedRatchet = computeToolSurfaceRatchet({
      services: [projService],
      agentProjection: projection,
      mcpProjection: projection,
      allowUntyped: ['list_records__proj.extra'],
      isListOperation: () => false,
    });
    expect(baseRatchet.baseline.untypedProperties).toContain('list_records__proj.extra');
    expect(projectedRatchet.baseline.untypedProperties).toEqual([]);
    expect(baseRatchet.baseline.envelopeViolations.length).toBe(1);
    expect(projectedRatchet.baseline.envelopeViolations).toEqual([]);
    expect(projectedRatchet.baseline.agentSchemaBytes).not.toBe(
      baseRatchet.baseline.agentSchemaBytes,
    );

    const fullProjPass = await checkToolSurface({
      services: [projService],
      outputJsonSchema: false,
      agentProjection: projection,
      mcpProjection: projection,
      schemaRatchet: {
        baseline: projectedRatchet.baseline,
        allowUntyped: ['list_records__proj.extra'],
        isListOperation: () => false,
      },
    });
    expect(fullProjPass.ok).toBe(true);
  });

  test('regression: structured AppError details & toolView defaults pass transportParity, typed CliConfig compiles cleanly, brace globs support wildcards, missing cwd reports finding, and duplicate/singleton case transports fail', async () => {
    const regContract = defineContract(
      { prefix: '/reg' },
      {
        search: withToolView(
          {
            method: 'GET',
            path: '/',
            desc: 'Search with toolView defaults and input-aware projection.',
            expose: ['HTTP', 'MCP', 'AGENT', 'CLI'] as const,
            input: z.object({
              limit: z.coerce.number().int().positive(),
              tag: z.string().optional(),
            }),
            output: z.object({
              items: z.array(z.string()),
              receivedLimit: z.number(),
            }),
          },
          {
            defaults: { limit: 5 },
            output: z.object({ count: z.number(), limit: z.number() }),
            project: (full, { input }) => ({
              count: full.items.length,
              limit: input.limit,
            }),
          },
        ),
        failStructured: {
          method: 'POST',
          path: '/fail',
          desc: 'Throws AppError with structured details.',
          expose: ['HTTP', 'MCP', 'AGENT', 'CLI'] as const,
          output: z.object({ ok: z.boolean() }),
        },
        events: {
          method: 'GET',
          path: '/events',
          desc: 'CLI stream command.',
          expose: ['HTTP', 'CLI'] as const,
          stream: { item: z.object({ n: z.number() }), encoding: 'ndjson' as const },
        },
      },
    );

    const regService = implement(regContract, {
      search: ({ input }) => ({ items: ['a', 'b'], receivedLimit: input.limit }),
      failStructured: () => {
        throw new AppError('CONFLICT', {
          status: 409,
          message: 'Record locked by another session',
          details: { lockId: 'lock-9', owner: 'alice' },
        });
      },
      events: async function* () {
        yield { n: 1 };
      },
    });

    const httpHandler = createHandler({ services: [regService] });
    const mcpHandler = createMcpHandler({
      serverInfo: { name: 'reg', version: '1.0.0' },
      auth: () => ({}),
      access: { open: 'public' },
      services: [regService],
      security: { allowedHosts: ['127.0.0.1'] },
    });
    const agentInvoker = createToolInvoker([regService], {
      transport: 'AGENT',
      access: { open: 'public' },
      toolSurface: true,
    });
    const cliInvoker = await createCliInvoker({
      name: 'reg',
      services: [regService],
      access: { open: 'public' },
    });

    // Typed CliConfig with globalOptions, resolveAuth, context, and services factory compiles with zero casts!
    const GlobalsSchema = z.object({ profile: z.string().default('dev') });
    interface TypedAuth {
      readonly token: string;
    }
    const typedCliConfig: CliConfig<
      TypedAuth,
      { readonly actor: string },
      typeof GlobalsSchema
    > = {
      name: 'typed-reg',
      version: '1.0.0',
      globalOptions: GlobalsSchema,
      resolveAuth: (globals) => ({ token: `tok-${globals.profile}` }),
      context: (auth, globals) => ({
        actor: `${auth?.token ?? 'anon'}:${globals.profile}`,
      }),
      services: () => [regService],
      access: { open: 'public' },
    };

    const dir = makeTempDir();
    mkdirSync(join(dir, 'docs', 'nested'), { recursive: true });
    writeFileSync(join(dir, 'README.md'), 'Use search__reg and events__reg.\n');
    writeFileSync(join(dir, 'docs', 'a.md'), 'Call search__reg.\n');
    writeFileSync(join(dir, 'docs', 'nested', 'b.txt'), 'Stream events__reg.\n');

    try {
      const okReport = await checkToolSurface({
        services: [regService],
        noRefs: false,
        outputJsonSchema: false,
        cliCallable: { config: typedCliConfig, globals: { profile: 'prod' } },
        transportParity: {
          http: { handler: httpHandler },
          mcp: { handler: mcpHandler },
          agent: { invoker: agentInvoker },
          cli: { invoker: cliInvoker },
          cases: [
            {
              name: 'toolView defaults and project input',
              service: '/reg',
              action: 'search',
              args: {},
              expect: 'ok',
            },
            {
              name: 'structured AppError details parity',
              service: '/reg',
              action: 'failStructured',
              expect: 'app_error',
              expectedCode: 'CONFLICT',
              expectedMessage: 'Record locked by another session',
            },
          ],
        },
        deadReferences: {
          cwd: dir,
          globs: ['docs/{*.md,nested/**/*.txt}', '{README.md,docs/*.md}'],
        },
      });
      expect(okReport.ok).toBe(true);

      // Missing cwd returns structured finding instead of throwing ENOENT.
      const missingCwd = await checkToolSurface({
        services: [regService],
        noRefs: false,
        outputJsonSchema: false,
        deadReferences: {
          cwd: join(dir, 'does-not-exist'),
          globs: ['docs/*.md'],
        },
      });
      expect(missingCwd.ok).toBe(false);
      expect(missingCwd.checks.deadReferences.findings[0]?.message).toContain(
        'does not exist',
      );

      // Duplicate and singleton case.transports fail explicitly instead of false-greening.
      const badTransports = await checkToolSurface({
        services: [regService],
        noRefs: false,
        outputJsonSchema: false,
        transportParity: {
          http: { handler: httpHandler },
          agent: { invoker: agentInvoker },
          cases: [
            {
              name: 'singleton',
              service: '/reg',
              action: 'search',
              args: {},
              expect: 'ok',
              transports: ['HTTP'],
            },
            {
              name: 'duplicate',
              service: '/reg',
              action: 'search',
              args: {},
              expect: 'ok',
              transports: ['HTTP', 'HTTP'],
            },
          ],
        },
      });
      expect(badTransports.ok).toBe(false);
      const msgs = badTransports.checks.transportParity.findings
        .map((f) => f.message)
        .join('\n');
      expect(msgs).toContain('at least two distinct transports');
      expect(msgs).toContain('Duplicate transport');
    } finally {
      await mcpHandler.close();
    }
  });

  test('mcpSurfaces-only services and runtimeTools are checked by getReads, outputJsonSchema, schemaRatchet, and deadReferences.includeDescriptions without duplicating root operations', async () => {
    const rootContract = defineContract(
      { prefix: '/root' },
      {
        ping: {
          method: 'GET',
          path: '/',
          desc: 'Root ping via ping__root.',
          expose: ['MCP', 'AGENT'] as const,
          output: z.object({ ok: z.boolean() }),
        },
      },
    );
    const rootService = implement(rootContract, { ping: () => ({ ok: true }) });

    const adminContract = defineContract(
      { prefix: '/admin' },
      {
        listAudit: {
          method: 'GET',
          path: '/audit',
          desc: 'Admin audit referencing ghost_admin_tool.',
          expose: ['MCP'] as const,
          input: z.object({ filter: z.unknown() }),
          output: z.array(z.object({ at: z.date() })),
        },
      },
    );
    const adminService = implement(adminContract, {
      listAudit: () => [{ at: new Date() }],
    });

    const adminRuntime = defineRuntimeTool({
      name: 'admin_runtime_read',
      description: 'Admin runtime referencing ghost_runtime_tool.',
      identity: { serviceName: 'admin', action: 'runtimeRead', method: 'GET' },
      input: z.object({ payload: z.unknown() }),
      output: z.object({ createdAt: z.date() }),
      expose: ['MCP'],
      handler: () => ({ createdAt: new Date() }),
    });

    const report = await checkToolSurface({
      services: [rootService],
      mcpSurfaces: {
        // Re-listing rootService here must not duplicate root operations.
        admin: { services: [rootService, adminService], runtimeTools: [adminRuntime] },
      },
      getReads: { registry: { reads: ['/root.ping'] } },
      deadReferences: { includeDescriptions: true },
      schemaRatchet: {
        baseline: {
          agentSchemaBytes: computeToolSurfaceRatchet({ services: [rootService] })
            .baseline.agentSchemaBytes,
          untypedProperties: [],
          envelopeViolations: [],
        },
      },
    });

    expect(report.ok).toBe(false);
    expect(report.checks.getReads.status).toBe('fail');
    const getReadsSubjects = report.checks.getReads.findings.map((item) => item.subject);
    expect(getReadsSubjects).toContain('/admin.listAudit');
    expect(getReadsSubjects).toContain('admin.runtimeRead');
    expect(getReadsSubjects).not.toContain('/root.ping');

    expect(report.checks.outputJsonSchema.status).toBe('fail');
    const outputSubjects = report.checks.outputJsonSchema.findings.map(
      (item) => item.subject,
    );
    expect(outputSubjects).toContain('/admin.listAudit.output');
    expect(outputSubjects).toContain('admin.runtimeRead.output');

    expect(report.checks.deadReferences.status).toBe('fail');
    const deadMessages = report.checks.deadReferences.findings
      .map((item) => item.message)
      .join('\n');
    expect(deadMessages).toContain('ghost_admin_tool');
    expect(deadMessages).toContain('ghost_runtime_tool');

    expect(report.checks.schemaRatchet.status).toBe('fail');
    expect(report.ratchet?.baseline.untypedProperties).toContain(
      'list_audit__admin.filter',
    );
    expect(report.ratchet?.baseline.untypedProperties).toContain(
      'admin_runtime_read.payload',
    );
    expect(
      report.ratchet?.baseline.envelopeViolations.some((entry) =>
        entry.startsWith('/admin.listAudit:'),
      ),
    ).toBe(true);

    // computeToolSurfaceRatchet honors mcpSurfaces directly too, and a matching clean surface passes.
    const directRatchet = computeToolSurfaceRatchet({
      services: [rootService],
      mcpSurfaces: {
        admin: { services: [rootService, adminService], runtimeTools: [adminRuntime] },
      },
    });
    expect(report.ratchet).toBeDefined();
    if (report.ratchet) {
      expect(directRatchet.baseline).toEqual(report.ratchet.baseline);
    }
  });

  test('schemaRatchet enforces one root array (items) and nextCursor across plain objects, unions, toolView, and runtime tools', async () => {
    const envContract = defineContract(
      { prefix: '/env' },
      {
        updateRecord: {
          method: 'POST',
          path: '/two-arrays',
          desc: 'Non-list operation returning items plus a second root array.',
          expose: ['AGENT'] as const,
          output: z.object({
            items: z.array(z.string()),
            extraRefs: z.array(z.string()),
          }),
        },
        fetchPage: {
          method: 'GET',
          path: '/has-more',
          desc: 'Non-list operation using hasMore beside items.',
          expose: ['AGENT'] as const,
          output: z.object({ items: z.array(z.string()), hasMore: z.boolean() }),
        },
        readFeed: {
          method: 'GET',
          path: '/multi-bad',
          desc: 'Operation violating both one-array and multiple forbidden cursor names.',
          expose: ['AGENT'] as const,
          output: z.object({
            items: z.array(z.string()),
            more: z.array(z.number()).nullable(),
            cursor: z.string(),
            hasMore: z.boolean(),
          }),
        },
        loadUnion: {
          method: 'GET',
          path: '/union-cursor',
          desc: 'Union where list branch uses cursor and non-list branch uses result.',
          expose: ['AGENT'] as const,
          output: z.union([
            z.object({ items: z.array(z.string()), cursor: z.string() }),
            z.object({ ok: z.boolean(), result: z.string() }),
          ]),
        },
        loadTagged: {
          method: 'GET',
          path: '/discriminated-result',
          desc: 'Discriminated union where list branch uses result beside nullable items.',
          expose: ['AGENT'] as const,
          output: z.discriminatedUnion('ok', [
            z.object({
              ok: z.literal(true),
              items: z.array(z.string()).nullable(),
              result: z.string(),
            }),
            z.object({ ok: z.literal(false), error: z.string() }),
          ]),
        },
        listOptionalError: {
          method: 'GET',
          path: '/list-union-ok',
          desc: 'List operation returning list envelope or error branch.',
          expose: ['AGENT'] as const,
          output: z.union([
            z.object({ items: z.array(z.string()), nextCursor: z.string().optional() }),
            z.object({ ok: z.literal(false), error: z.string() }),
          ]),
        },
        listMixedBranch: {
          method: 'GET',
          path: '/list-union-errors-array',
          desc: 'List union where the error branch carries its own non-list array.',
          expose: ['AGENT'] as const,
          output: z.union([
            z.object({ items: z.array(z.string()) }),
            z.object({ ok: z.literal(false), errors: z.array(z.string()) }),
          ]),
        },
        listWrongUnion: {
          method: 'GET',
          path: '/list-union-bad',
          desc: 'List operation whose union has no branch with array items.',
          expose: ['AGENT'] as const,
          output: z.union([
            z.object({ rows: z.array(z.string()) }),
            z.object({ ok: z.literal(false) }),
          ]),
        },
        fetchClean: {
          method: 'GET',
          path: '/clean',
          desc: 'Canonical list envelope with nextCursor.',
          expose: ['AGENT'] as const,
          output: z.object({
            items: z.array(z.string()),
            nextCursor: z.string().optional(),
          }),
        },
        summaryCount: {
          method: 'GET',
          path: '/non-array-items',
          desc: 'Object with numeric items count and unrelated arrays/result.',
          expose: ['AGENT'] as const,
          output: z.object({
            items: z.number(),
            result: z.string(),
            tags: z.array(z.string()),
            other: z.array(z.string()),
          }),
        },
        viewEnvelope: withToolView(
          {
            method: 'GET',
            path: '/view-envelope',
            desc: 'Clean base output with a non-conforming toolView output.',
            expose: ['AGENT'] as const,
            output: z.object({
              items: z.array(z.string()),
              nextCursor: z.string().optional(),
            }),
          },
          {
            output: z.object({ items: z.array(z.string()), hasMore: z.boolean() }),
            project: (out) => ({
              items: out.items,
              hasMore: out.nextCursor !== undefined,
            }),
          },
        ),
      },
    );

    const envService = implement(envContract, {
      updateRecord: () => ({ items: [], extraRefs: [] }),
      fetchPage: () => ({ items: [], hasMore: false }),
      readFeed: () => ({ items: [], more: null, cursor: '', hasMore: false }),
      loadUnion: () => ({ ok: true, result: 'done' }),
      loadTagged: () => ({ ok: false, error: 'none' }),
      listOptionalError: () => ({ items: [] }),
      listMixedBranch: () => ({ items: [] }),
      listWrongUnion: () => ({ ok: false }),
      fetchClean: () => ({ items: [] }),
      summaryCount: () => ({ items: 0, result: 'ok', tags: [], other: [] }),
      viewEnvelope: () => ({ items: [] }),
    });

    const runtimeEnvelope = defineRuntimeTool({
      name: 'env_runtime_list',
      description: 'Runtime tool with forbidden cursor name.',
      identity: { serviceName: 'env', action: 'runtimeEnvelope', method: 'GET' },
      input: z.object({}),
      output: z.object({ items: z.array(z.string()), cursor: z.string() }),
      expose: ['AGENT'],
      handler: () => ({ items: [], cursor: 'c1' }),
    });

    const report = await checkToolSurface({
      services: [envService],
      runtimeTools: [runtimeEnvelope],
      schemaRatchet: {
        baseline: { agentSchemaBytes: 0, untypedProperties: [], envelopeViolations: [] },
      },
    });

    expect(report.ratchet?.baseline.envelopeViolations).toEqual([
      '/env.fetchPage: the cursor of a list is nextCursor, not hasMore',
      '/env.listWrongUnion: list operation must return an object envelope with an array "items" property',
      '/env.loadTagged: the cursor of a list is nextCursor, not result',
      '/env.loadUnion: the cursor of a list is nextCursor, not cursor',
      '/env.readFeed: a list carries one array, items, at its root; found: items, more',
      '/env.readFeed: the cursor of a list is nextCursor, not cursor',
      '/env.readFeed: the cursor of a list is nextCursor, not hasMore',
      '/env.updateRecord: a list carries one array, items, at its root; found: extraRefs, items',
      '/env.viewEnvelope (toolView): the cursor of a list is nextCursor, not hasMore',
      'env.runtimeEnvelope: the cursor of a list is nextCursor, not cursor',
    ]);

    // Disabling isListOperation suppresses only the missing-items rule, never one-array / nextCursor.
    const withoutListOp = computeToolSurfaceRatchet({
      services: [envService],
      runtimeTools: [runtimeEnvelope],
      isListOperation: () => false,
    });
    expect(withoutListOp.baseline.envelopeViolations).not.toContain(
      '/env.listWrongUnion: list operation must return an object envelope with an array "items" property',
    );
    expect(withoutListOp.baseline.envelopeViolations).toContain(
      '/env.updateRecord: a list carries one array, items, at its root; found: extraRefs, items',
    );
    expect(withoutListOp.baseline.envelopeViolations).toContain(
      '/env.loadUnion: the cursor of a list is nextCursor, not cursor',
    );
  });

  test('schemaRatchet handles JSON Schema $ref, cycles, allOf intersections, tuples, wide unions, and mixed bare-array unions', () => {
    const sharedEscapedArray = z.array(z.string()).meta({ id: 'a/b~c' });
    const sharedPercentArray = z.array(z.string()).meta({ id: 'a%20b' });
    const recursiveArray: z.ZodType = z.lazy(() => z.array(recursiveArray));
    const rootRefArray = z.array(z.string()).meta({ id: 'RootArrayRef' });
    const rootRefListObject = z
      .object({ items: z.array(z.string()), cursor: z.string() })
      .meta({ id: 'RootListObject' });
    const namedUnionBranchList = z
      .object({ kind: z.literal('list'), items: z.array(z.string()) })
      .meta({ id: 'NamedUnionList' });
    const namedUnionBranchOther = z
      .object({ kind: z.literal('other'), cursor: z.string() })
      .meta({ id: 'NamedUnionOther' });
    const namedTotalObj = z.object({ total: z.number() }).meta({ id: 'NamedTotalObj' });
    const namedItemsRef = z
      .object({ items: z.array(z.string()) })
      .meta({ id: 'NamedItemsRef' });
    const selfCycle: z.ZodType = z.lazy(() => selfCycle);

    // 69-branch flat discriminatedUnion: verifies no silent truncation at >64 branches.
    const makeWideBranches = (tail: z.ZodObject<z.ZodRawShape>) => {
      const first = z.object({ kind: z.literal('v0'), value: z.number() });
      const rest = Array.from({ length: 67 }, (_, index) =>
        z.object({ kind: z.literal(`v${index + 1}`), value: z.number() }),
      );
      return [first, ...rest, tail] as const;
    };
    const wideBadUnion = z.discriminatedUnion(
      'kind',
      makeWideBranches(
        z.object({
          kind: z.literal('list'),
          items: z.array(z.string()),
          cursor: z.string(),
        }),
      ),
    );
    const wideCleanListUnion = z.discriminatedUnion(
      'kind',
      makeWideBranches(
        z.object({
          kind: z.literal('list'),
          items: z.array(z.string()),
          nextCursor: z.string().optional(),
        }),
      ),
    );

    const edgeContract = defineContract(
      { prefix: '/edge' },
      {
        sharedPointerArrays: {
          method: 'GET',
          path: '/shared-ref',
          desc: 'Two root arrays sharing one RFC 6901 escaped $ref.',
          expose: ['AGENT'] as const,
          output: z.object({ items: sharedEscapedArray, more: sharedEscapedArray }),
        },
        sharedPercentArrays: {
          method: 'GET',
          path: '/percent-ref',
          desc: 'Two root arrays sharing a $ref ID containing literal %20.',
          expose: ['AGENT'] as const,
          output: z.object({ items: sharedPercentArray, more: sharedPercentArray }),
        },
        recursiveArrays: {
          method: 'GET',
          path: '/rec-ref',
          desc: 'Two root arrays sharing one recursive z.lazy $ref.',
          expose: ['AGENT'] as const,
          output: z.object({ items: recursiveArray, extra: recursiveArray }),
        },
        rootRefBare: {
          method: 'GET',
          path: '/root-ref-bare',
          desc: 'Bare array behind a root $ref.',
          expose: ['AGENT'] as const,
          output: rootRefArray,
        },
        rootRefObject: {
          method: 'GET',
          path: '/root-ref-obj',
          desc: 'Root object behind a $ref with forbidden cursor.',
          expose: ['AGENT'] as const,
          output: rootRefListObject,
        },
        allOfBare: {
          method: 'GET',
          path: '/allof-bare',
          desc: 'Bare array formed by intersecting two array schemas.',
          expose: ['AGENT'] as const,
          output: z.intersection(z.array(z.string()), z.array(z.string()).min(1)),
        },
        listMixedBareAndBadObject: {
          method: 'GET',
          path: '/mixed-bare',
          desc: 'List union mixing a bare array and a non-conforming list object.',
          expose: ['AGENT'] as const,
          output: z.union([
            z.array(z.string()),
            z.object({ items: z.array(z.string()), cursor: z.string() }),
          ]),
        },
        allOfCartesian: {
          method: 'GET',
          path: '/allof-cartesian',
          desc: 'Intersection of two unions where one combined branch pairs items with hasMore.',
          expose: ['AGENT'] as const,
          output: z.intersection(
            z.union([
              z.object({ kind: z.literal('list'), items: z.array(z.string()) }),
              z.object({ kind: z.literal('empty') }),
            ]),
            z.union([
              z.object({ hasMore: z.boolean() }),
              z.object({ nextCursor: z.string() }),
            ]),
          ),
        },
        allOfIsolatedBranches: {
          method: 'GET',
          path: '/allof-isolated',
          desc: 'Real allOf (named $ref members) keeping cursor on a non-list union branch.',
          expose: ['AGENT'] as const,
          output: z.intersection(
            z.union([namedUnionBranchList, namedUnionBranchOther]),
            namedTotalObj,
          ),
        },
        allOfCollisionArrayKept: {
          method: 'GET',
          path: '/allof-collision-ok',
          desc: 'Real allOf intersecting matching array items schemas keeps array type and flags cursor.',
          expose: ['AGENT'] as const,
          output: z.intersection(
            namedItemsRef,
            z.object({ items: z.array(z.string()).min(1), cursor: z.string() }),
          ),
        },
        allOfCollisionTypeExcluded: {
          method: 'GET',
          path: '/allof-collision-excluded',
          desc: 'Real allOf intersecting array items with string items excludes array type.',
          expose: ['AGENT'] as const,
          output: z.intersection(
            namedItemsRef,
            z.object({ items: z.string(), cursor: z.string() }),
          ),
        },
        allOfExcludesArray: {
          method: 'GET',
          path: '/allof-excludes-array',
          desc: 'Intersection with an object excludes array root while keeping object rules.',
          expose: ['AGENT'] as const,
          output: z.intersection(
            z.union([z.array(z.string()), z.object({ items: z.array(z.string()) })]),
            z.object({ cursor: z.string() }),
          ),
        },
        allOfEnumExcludesArray: {
          method: 'GET',
          path: '/allof-enum-excludes',
          desc: 'Intersection with mixed-type literal enum (no type keyword) excludes array root.',
          expose: ['AGENT'] as const,
          output: z.intersection(
            z.union([z.array(z.string()), z.string()]),
            z.literal(['a', 1]),
          ),
        },
        allOfNeverExcludesObject: {
          method: 'GET',
          path: '/allof-never-excludes',
          desc: 'Intersection with z.never() (not: {}) excludes object branch.',
          expose: ['AGENT'] as const,
          output: z.intersection(
            z.object({ items: z.array(z.string()), cursor: z.string() }),
            z.never(),
          ),
        },
        listAllOfWithRecord: {
          method: 'GET',
          path: '/list-allof-record',
          desc: 'List envelope intersected with a neutral record schema satisfies list requirement.',
          expose: ['AGENT'] as const,
          output: z.intersection(
            z.object({ items: z.array(z.string()), nextCursor: z.string().optional() }),
            z.record(z.string(), z.unknown()),
          ),
        },
        allOfWithRecordBad: {
          method: 'GET',
          path: '/allof-record-bad',
          desc: 'List envelope with cursor intersected with a neutral record still flags cursor.',
          expose: ['AGENT'] as const,
          output: z.intersection(
            z.object({ items: z.array(z.string()), cursor: z.string() }),
            z.record(z.string(), z.unknown()),
          ),
        },
        wideUnionBad: {
          method: 'GET',
          path: '/wide-union-bad',
          desc: 'Flat 69-branch union catches cursor on branch 69.',
          expose: ['AGENT'] as const,
          output: wideBadUnion,
        },
        listWideUnionClean: {
          method: 'GET',
          path: '/wide-union-clean',
          desc: 'Flat 69-branch list union accepts canonical items on branch 69.',
          expose: ['AGENT'] as const,
          output: wideCleanListUnion,
        },
        tupleBesideItems: {
          method: 'GET',
          path: '/tuple-second-array',
          desc: 'Tuple property beside items counts as a second root array.',
          expose: ['AGENT'] as const,
          output: z.object({
            items: z.array(z.string()),
            pair: z.tuple([z.string(), z.number()]),
          }),
        },
        protoPropertyBesideItems: {
          method: 'GET',
          path: '/proto-prop',
          desc: 'Own __proto__ array property beside items is caught cleanly without prototype pollution.',
          expose: ['AGENT'] as const,
          output: z.object({
            items: z.array(z.string()),
            ['__proto__']: z.array(z.string()),
          }),
        },
        directCycle: {
          method: 'GET',
          path: '/direct-cycle',
          desc: 'Direct recursive schema terminates without stack overflow.',
          expose: ['AGENT'] as const,
          output: selfCycle,
        },
      },
    );

    const edgeService = implement(edgeContract, {
      sharedPointerArrays: () => ({ items: [], more: [] }),
      sharedPercentArrays: () => ({ items: [], more: [] }),
      recursiveArrays: () => ({ items: [], extra: [] }),
      rootRefBare: () => [],
      rootRefObject: () => ({ items: [], cursor: 'c' }),
      allOfBare: () => ['a'],
      listMixedBareAndBadObject: () => [],
      allOfCartesian: () => ({ kind: 'empty', hasMore: false }),
      allOfIsolatedBranches: () => ({ kind: 'list', items: [], total: 0 }),
      allOfCollisionArrayKept: () => ({ items: ['a'], cursor: 'c' }),
      allOfCollisionTypeExcluded: () => {
        throw new Error('unsatisfiable schema');
      },
      allOfExcludesArray: () => ({ items: [], cursor: 'c' }),
      allOfEnumExcludesArray: () => 'a',
      allOfNeverExcludesObject: () => {
        throw new Error('unsatisfiable schema');
      },
      listAllOfWithRecord: () => ({ items: [] }),
      allOfWithRecordBad: () => ({ items: [], cursor: 'c' }),
      wideUnionBad: () => ({ kind: 'v0', value: 0 }),
      listWideUnionClean: () => ({ kind: 'v0', value: 0 }),
      tupleBesideItems: () => ({ items: [], pair: ['a', 1] }),
      protoPropertyBesideItems: () => ({ items: [], ['__proto__']: [] }),
      directCycle: () => null,
    });

    const snapshot = computeToolSurfaceRatchet({ services: [edgeService] });
    expect(snapshot.baseline.envelopeViolations).toEqual([
      '/edge.allOfBare: root output must be an object envelope, not a bare array',
      '/edge.allOfCartesian: the cursor of a list is nextCursor, not hasMore',
      '/edge.allOfCollisionArrayKept: the cursor of a list is nextCursor, not cursor',
      '/edge.allOfExcludesArray: the cursor of a list is nextCursor, not cursor',
      '/edge.allOfWithRecordBad: the cursor of a list is nextCursor, not cursor',
      '/edge.listMixedBareAndBadObject: root output must be an object envelope, not a bare array',
      '/edge.listMixedBareAndBadObject: the cursor of a list is nextCursor, not cursor',
      '/edge.protoPropertyBesideItems: a list carries one array, items, at its root; found: __proto__, items',
      '/edge.recursiveArrays: a list carries one array, items, at its root; found: extra, items',
      '/edge.rootRefBare: root output must be an object envelope, not a bare array',
      '/edge.rootRefObject: the cursor of a list is nextCursor, not cursor',
      '/edge.sharedPercentArrays: a list carries one array, items, at its root; found: items, more',
      '/edge.sharedPointerArrays: a list carries one array, items, at its root; found: items, more',
      '/edge.tupleBesideItems: a list carries one array, items, at its root; found: items, pair',
      '/edge.wideUnionBad: the cursor of a list is nextCursor, not cursor',
    ]);
  });

  test('operationEffects enforces explicit effect on POST/PUT/PATCH/DELETE, honors ratchet debts, excludes GET/HEAD, and rejects invalid/stale/proto debts', async () => {
    const unlabeledContract = defineContract(
      { prefix: '/effects' },
      {
        readGet: {
          method: 'GET',
          path: '/',
          desc: 'Ordinary GET without effect.',
          expose: ['HTTP', 'MCP', 'AGENT'] as const,
          output: z.object({ ok: z.boolean() }),
        },
        probeHead: {
          method: 'HEAD',
          path: '/probe',
          desc: 'HTTP HEAD without effect.',
          expose: ['HTTP'] as const,
          rawResponse: true as const,
        },
        searchHintOnly: {
          method: 'POST',
          path: '/search',
          desc: 'POST with readOnlyHint annotation but no explicit effect.',
          expose: ['HTTP', 'MCP', 'AGENT'] as const,
          tool: { annotations: { readOnlyHint: true } },
          output: z.object({ items: z.array(z.string()) }),
        },
        replacePut: {
          method: 'PUT',
          path: '/replace',
          desc: 'PUT without explicit effect.',
          expose: ['HTTP', 'MCP', 'AGENT'] as const,
          output: z.object({ ok: z.boolean() }),
        },
        patchItem: {
          method: 'PATCH',
          path: '/patch',
          desc: 'PATCH without explicit effect.',
          expose: ['HTTP', 'MCP', 'AGENT'] as const,
          output: z.object({ ok: z.boolean() }),
        },
        removeDelete: {
          method: 'DELETE',
          path: '/remove',
          desc: 'DELETE without explicit effect.',
          expose: ['HTTP', 'MCP', 'AGENT'] as const,
          output: z.object({ ok: z.boolean() }),
        },
        labeledReadPost: {
          method: 'POST',
          path: '/query',
          desc: 'POST explicitly marked read.',
          effect: 'read' as const,
          expose: ['HTTP', 'MCP', 'AGENT'] as const,
          output: z.object({ ok: z.boolean() }),
        },
        labeledWriteDelete: {
          method: 'DELETE',
          path: '/purge',
          desc: 'DELETE explicitly marked write.',
          effect: 'write' as const,
          expose: ['HTTP', 'MCP', 'AGENT'] as const,
          output: z.object({ ok: z.boolean() }),
        },
      },
    );
    const unlabeledService = implement(unlabeledContract, {
      readGet: () => ({ ok: true }),
      probeHead: () => new Response(null, { status: 200 }),
      searchHintOnly: () => ({ items: [] }),
      replacePut: () => ({ ok: true }),
      patchItem: () => ({ ok: true }),
      removeDelete: () => ({ ok: true }),
      labeledReadPost: () => ({ ok: true }),
      labeledWriteDelete: () => ({ ok: true }),
    });

    const unlabeledRuntime = defineRuntimeTool({
      name: 'rt_post_op',
      description: 'Runtime POST without effect.',
      identity: { serviceName: 'rt', action: 'postOp', method: 'POST' },
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
      expose: ['MCP', 'AGENT'],
      handler: () => ({ ok: true }),
    });

    const mcpOnlyContract = defineContract(
      { prefix: '/mcpOnly' },
      {
        patchOp: {
          method: 'PATCH',
          path: '/op',
          desc: 'MCP-surface-only PATCH without effect.',
          expose: ['MCP'] as const,
          output: z.object({ ok: z.boolean() }),
        },
      },
    );
    const mcpOnlyService = implement(mcpOnlyContract, { patchOp: () => ({ ok: true }) });
    const mcpOnlyRuntime = defineRuntimeTool({
      name: 'mcp_rt_del_op',
      description: 'MCP-surface-only runtime DELETE without effect.',
      identity: { serviceName: 'mcpRt', action: 'delOp', method: 'DELETE' },
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
      expose: ['MCP'],
      handler: () => ({ ok: true }),
    });

    // 1. Omitted operationEffects is skipped cleanly.
    const skipped = await checkToolSurface({
      services: [unlabeledService],
      runtimeTools: [unlabeledRuntime],
      mcpSurfaces: {
        admin: { services: [mcpOnlyService], runtimeTools: [mcpOnlyRuntime] },
      },
      noRefs: false,
      outputJsonSchema: false,
    });
    expect(skipped.ok).toBe(true);
    expect(skipped.checks.operationEffects.status).toBe('skipped');
    expect(skipped.checks.operationEffects.findings).toEqual([]);

    // 2. Strict operationEffects: true catches unlabeled POST/PUT/PATCH/DELETE (including
    //    POST with readOnlyHint: true, runtimeTools, and mcpSurfaces-only ops) while skipping GET/HEAD.
    const strictFail = await checkToolSurface({
      services: [unlabeledService],
      runtimeTools: [unlabeledRuntime],
      mcpSurfaces: {
        admin: { services: [mcpOnlyService], runtimeTools: [mcpOnlyRuntime] },
      },
      noRefs: false,
      outputJsonSchema: false,
      operationEffects: true,
    });
    expect(strictFail.ok).toBe(false);
    expect(strictFail.checks.operationEffects.status).toBe('fail');
    for (const item of strictFail.checks.operationEffects.findings) {
      expect(() => ToolSurfaceFindingSchema.parse(item)).not.toThrow();
    }
    expect(
      strictFail.checks.operationEffects.findings.map((item) => item.subject),
    ).toEqual([
      '/effects.patchItem',
      '/effects.removeDelete',
      '/effects.replacePut',
      '/effects.searchHintOnly',
      '/mcpOnly.patchOp',
      'mcpRt.delOp',
      'rt.postOp',
    ]);

    // formatToolSurfaceReport and assertToolSurface surface operationEffects failures cleanly.
    const formattedStrict = formatToolSurfaceReport(strictFail);
    expect(formattedStrict).toContain('- [operationEffects] (7):');
    expect(formattedStrict).toContain('/effects.searchHintOnly');
    expect(formattedStrict).toContain(
      "must declare an explicit effect: 'read' | 'write'",
    );
    expect(formattedStrict).toContain('operationEffects.debts');

    let caughtAssert: unknown;
    try {
      await assertToolSurface({
        services: [unlabeledService],
        runtimeTools: [unlabeledRuntime],
        mcpSurfaces: {
          admin: { services: [mcpOnlyService], runtimeTools: [mcpOnlyRuntime] },
        },
        noRefs: false,
        outputJsonSchema: false,
        operationEffects: true,
      });
    } catch (error) {
      caughtAssert = error;
    }
    expect(caughtAssert).toBeInstanceOf(ToolSurfaceError);
    if (caughtAssert instanceof ToolSurfaceError) {
      expect(caughtAssert.report.checks.operationEffects.status).toBe('fail');
      expect(caughtAssert.message).toBe(formattedStrict);
      expect(caughtAssert.message).toContain('- [operationEffects]');
    }

    // 3. Clean labeled surface passes operationEffects: true (GET and HEAD without effect pass).
    const cleanContract = defineContract(
      { prefix: '/clean' },
      {
        readGet: {
          method: 'GET',
          path: '/',
          desc: 'GET without effect.',
          expose: ['HTTP', 'MCP', 'AGENT'] as const,
          output: z.object({ ok: z.boolean() }),
        },
        probeHead: {
          method: 'HEAD',
          path: '/probe',
          desc: 'HEAD without effect.',
          expose: ['HTTP'] as const,
          rawResponse: true as const,
        },
        searchPost: {
          method: 'POST',
          path: '/search',
          desc: 'POST read.',
          effect: 'read' as const,
          expose: ['HTTP', 'MCP', 'AGENT'] as const,
          output: z.object({ ok: z.boolean() }),
        },
        replacePut: {
          method: 'PUT',
          path: '/replace',
          desc: 'PUT write.',
          effect: 'write' as const,
          expose: ['HTTP', 'MCP', 'AGENT'] as const,
          output: z.object({ ok: z.boolean() }),
        },
        patchItem: {
          method: 'PATCH',
          path: '/patch',
          desc: 'PATCH write.',
          effect: 'write' as const,
          expose: ['HTTP', 'MCP', 'AGENT'] as const,
          output: z.object({ ok: z.boolean() }),
        },
        removeDelete: {
          method: 'DELETE',
          path: '/remove',
          desc: 'DELETE write.',
          effect: 'write' as const,
          expose: ['HTTP', 'MCP', 'AGENT'] as const,
          output: z.object({ ok: z.boolean() }),
        },
      },
    );
    const cleanService = implement(cleanContract, {
      readGet: () => ({ ok: true }),
      probeHead: () => new Response(null, { status: 200 }),
      searchPost: () => ({ ok: true }),
      replacePut: () => ({ ok: true }),
      patchItem: () => ({ ok: true }),
      removeDelete: () => ({ ok: true }),
    });
    const cleanRuntime = defineRuntimeTool({
      name: 'clean_rt_post',
      description: 'Labeled runtime POST.',
      identity: {
        serviceName: 'cleanRt',
        action: 'search',
        method: 'POST',
        effect: 'read',
      },
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
      expose: ['MCP', 'AGENT'],
      handler: () => ({ ok: true }),
    });
    const cleanMcpContract = defineContract(
      { prefix: '/cleanMcp' },
      {
        deleteOp: {
          method: 'DELETE',
          path: '/op',
          desc: 'Labeled MCP DELETE.',
          effect: 'write' as const,
          expose: ['MCP'] as const,
          output: z.object({ ok: z.boolean() }),
        },
      },
    );
    const cleanMcpService = implement(cleanMcpContract, {
      deleteOp: () => ({ ok: true }),
    });

    const cleanPass = await assertToolSurface({
      services: [cleanService],
      runtimeTools: [cleanRuntime],
      mcpSurfaces: { admin: { services: [cleanMcpService] } },
      noRefs: false,
      outputJsonSchema: false,
      operationEffects: true,
    });
    expect(cleanPass.ok).toBe(true);
    expect(cleanPass.checks.operationEffects.status).toBe('pass');

    // Empty debts object (and null-prototype plain object) pass on a clean surface.
    const emptyDebtsPass = await checkToolSurface({
      services: [cleanService],
      runtimeTools: [cleanRuntime],
      mcpSurfaces: { admin: { services: [cleanMcpService] } },
      noRefs: false,
      outputJsonSchema: false,
      operationEffects: { debts: {} },
    });
    expect(emptyDebtsPass.ok).toBe(true);
    expect(emptyDebtsPass.checks.operationEffects.status).toBe('pass');

    const nullProtoDebts: Record<string, string> = Object.assign(Object.create(null), {
      '/effects.patchItem': 'Legacy PATCH in null-proto map',
      '/effects.removeDelete': 'Legacy DELETE in null-proto map',
      '/effects.replacePut': 'Legacy PUT in null-proto map',
      '/effects.searchHintOnly': 'Legacy POST in null-proto map',
    });
    const nullProtoPass = await checkToolSurface({
      services: [unlabeledService],
      noRefs: false,
      outputJsonSchema: false,
      operationEffects: { debts: nullProtoDebts },
    });
    expect(nullProtoPass.ok).toBe(true);
    expect(nullProtoPass.checks.operationEffects.status).toBe('pass');

    // 4. Ratchet debts pass when every unlabeled non-GET/HEAD operation has a non-empty reason.
    const debtPass = await checkToolSurface({
      services: [unlabeledService],
      runtimeTools: [unlabeledRuntime],
      mcpSurfaces: {
        admin: { services: [mcpOnlyService], runtimeTools: [mcpOnlyRuntime] },
      },
      noRefs: false,
      outputJsonSchema: false,
      operationEffects: {
        debts: {
          '/effects.patchItem': 'Legacy PATCH awaiting classification',
          '/effects.removeDelete': 'Legacy DELETE awaiting classification',
          '/effects.replacePut': 'Legacy PUT awaiting classification',
          '/effects.searchHintOnly': 'Legacy POST search using readOnlyHint only',
          '/mcpOnly.patchOp': 'Legacy MCP-only PATCH',
          'mcpRt.delOp': 'Legacy MCP-only runtime DELETE',
          'rt.postOp': 'Legacy runtime POST',
        },
      },
    });
    expect(debtPass.ok).toBe(true);
    expect(debtPass.checks.operationEffects.status).toBe('pass');

    // 5. Ratchet debts reject empty reason, stale debt, debts on ops declaring effect read/write,
    //    debt on GET (naming getReads), and debt on HEAD.
    const badDebts = await checkToolSurface({
      services: [unlabeledService],
      noRefs: false,
      outputJsonSchema: false,
      operationEffects: {
        debts: {
          '/effects.patchItem': '   ',
          '/effects.removeDelete': 'Legacy DELETE',
          '/effects.replacePut': 'Legacy PUT',
          '/effects.searchHintOnly': 'Legacy POST',
          '/effects.labeledReadPost': 'Already declares effect read',
          '/effects.labeledWriteDelete': 'Already declares effect write',
          '/effects.readGet': 'GET should be tracked in getReads',
          '/effects.probeHead': 'HEAD needs no effect debt',
          '/effects.removedOp': 'Operation was deleted',
        },
      },
    });
    expect(badDebts.ok).toBe(false);
    expect(badDebts.checks.operationEffects.status).toBe('fail');
    for (const item of badDebts.checks.operationEffects.findings) {
      expect(() => ToolSurfaceFindingSchema.parse(item)).not.toThrow();
    }
    expect(badDebts.checks.operationEffects.findings.map((item) => item.subject)).toEqual(
      [
        '/effects.patchItem',
        '/effects.labeledReadPost',
        '/effects.labeledWriteDelete',
        '/effects.probeHead',
        '/effects.readGet',
        '/effects.removedOp',
      ],
    );
    const bySubject = new Map(
      badDebts.checks.operationEffects.findings.map((item) => [
        item.subject,
        item.message,
      ]),
    );
    expect(bySubject.get('/effects.patchItem')).toContain('non-empty reason');
    expect(bySubject.get('/effects.labeledReadPost')).toContain("effect: 'read'");
    expect(bySubject.get('/effects.labeledWriteDelete')).toContain("effect: 'write'");
    expect(bySubject.get('/effects.readGet')).toContain('getReads');
    expect(bySubject.get('/effects.probeHead')).toContain('HEAD');
    expect(bySubject.get('/effects.removedOp')).toContain('Stale');

    // 6. JSON.parse prototype keys (__proto__, constructor), empty key "", and whitespace-only key
    //    are rejected safely with non-empty schema-valid subjects.
    const protoDebts: Record<string, string> = JSON.parse(
      '{"__proto__":"proto reason","constructor":"ctor reason","":"empty key reason","   ":"whitespace key reason"}',
    );
    const protoReport = await checkToolSurface({
      services: [cleanService],
      noRefs: false,
      outputJsonSchema: false,
      operationEffects: { debts: protoDebts },
    });
    expect(protoReport.ok).toBe(false);
    for (const item of protoReport.checks.operationEffects.findings) {
      expect(() => ToolSurfaceFindingSchema.parse(item)).not.toThrow();
    }
    expect(
      protoReport.checks.operationEffects.findings.map((item) => item.subject),
    ).toEqual(['debts', 'debts', '__proto__', 'constructor']);
    expect(protoReport.checks.operationEffects.findings[0]?.message).toMatch(
      /non-empty "service\.action"/,
    );
    expect(protoReport.checks.operationEffects.findings[1]?.message).toMatch(
      /non-empty "service\.action"/,
    );

    // 7. Unknown config keys, malformed/non-plain-object configs, and non-string debt reasons fail closed.
    const unknownKeyCfg: ToolSurfaceCheckConfig['operationEffects'] =
      JSON.parse('{"debt":{}}');
    const unknownKeyReport = await checkToolSurface({
      services: [cleanService],
      noRefs: false,
      outputJsonSchema: false,
      operationEffects: unknownKeyCfg,
    });
    expect(unknownKeyReport.ok).toBe(false);
    expect(
      unknownKeyReport.checks.operationEffects.findings.every(
        (item) => item.subject === 'operationEffects',
      ),
    ).toBe(true);
    expect(
      unknownKeyReport.checks.operationEffects.findings.some((item) =>
        item.message.includes('unknown key'),
      ),
    ).toBe(true);

    const extraKeyCfg: ToolSurfaceCheckConfig['operationEffects'] = JSON.parse(
      '{"debts":{},"extra":true}',
    );
    const extraKeyReport = await checkToolSurface({
      services: [cleanService],
      noRefs: false,
      outputJsonSchema: false,
      operationEffects: extraKeyCfg,
    });
    expect(extraKeyReport.ok).toBe(false);
    expect(extraKeyReport.checks.operationEffects.findings[0]?.subject).toBe(
      'operationEffects',
    );
    expect(extraKeyReport.checks.operationEffects.findings[0]?.message).toContain(
      '"extra"',
    );

    const malformedConfigs: Array<ToolSurfaceCheckConfig['operationEffects']> = [
      JSON.parse('false'),
      JSON.parse('null'),
      JSON.parse('{}'),
      JSON.parse('{"debts":[]}'),
      { debts: Object.assign(new Map([['stale.op', 'reason']])) },
      { debts: Object.assign(new Date()) },
      { debts: Object.create({ 'stale.op': 'reason' }) },
      Object.create({ debts: {} }),
    ];
    for (const badConfig of malformedConfigs) {
      const badReport = await checkToolSurface({
        services: [cleanService],
        noRefs: false,
        outputJsonSchema: false,
        operationEffects: badConfig,
      });
      expect(badReport.ok).toBe(false);
      expect(badReport.checks.operationEffects.status).toBe('fail');
      expect(badReport.checks.operationEffects.findings[0]?.subject).toBe(
        'operationEffects',
      );
      for (const item of badReport.checks.operationEffects.findings) {
        expect(() => ToolSurfaceFindingSchema.parse(item)).not.toThrow();
      }
    }

    const nonStringReasonDebts: Record<string, string> = JSON.parse(
      '{"/effects.patchItem":"Legacy PATCH","/effects.removeDelete":"Legacy DELETE","/effects.replacePut":null,"/effects.searchHintOnly":42}',
    );
    const nonStringReport = await checkToolSurface({
      services: [unlabeledService],
      noRefs: false,
      outputJsonSchema: false,
      operationEffects: { debts: nonStringReasonDebts },
    });
    expect(nonStringReport.ok).toBe(false);
    expect(
      nonStringReport.checks.operationEffects.findings.map((item) => item.subject),
    ).toEqual(['/effects.replacePut', '/effects.searchHintOnly']);
    expect(nonStringReport.checks.operationEffects.findings[0]?.message).toContain(
      'got null',
    );
    expect(nonStringReport.checks.operationEffects.findings[1]?.message).toContain(
      'got number',
    );

    // 8. Missing/invalid runtime HTTP method and invalid effect (on POST, GET, and HEAD) fail closed
    //    and are never excused by debts.
    const invalidMethodRuntime = {
      ...defineRuntimeTool({
        name: 'bad_method_rt',
        description: 'Invalid HTTP method runtime tool.',
        identity: { serviceName: 'bad', action: 'method', method: 'POST' },
        input: z.object({}),
        output: z.object({ ok: z.boolean() }),
        expose: ['MCP'],
        handler: () => ({ ok: true }),
      }),
      identity: JSON.parse('{"serviceName":"bad","action":"method","method":"OPTIONS"}'),
    };
    const missingMethodRuntime = {
      ...defineRuntimeTool({
        name: 'missing_method_rt',
        description: 'Missing HTTP method runtime tool.',
        identity: { serviceName: 'bad', action: 'missing', method: 'POST' },
        input: z.object({}),
        output: z.object({ ok: z.boolean() }),
        expose: ['MCP'],
        handler: () => ({ ok: true }),
      }),
      identity: JSON.parse('{"serviceName":"bad","action":"missing"}'),
    };
    const invalidEffectRuntime = {
      ...defineRuntimeTool({
        name: 'bad_effect_rt',
        description: 'Invalid effect runtime tool.',
        identity: {
          serviceName: 'bad',
          action: 'effect',
          method: 'POST',
          effect: 'write',
        },
        input: z.object({}),
        output: z.object({ ok: z.boolean() }),
        expose: ['MCP'],
        handler: () => ({ ok: true }),
      }),
      identity: JSON.parse(
        '{"serviceName":"bad","action":"effect","method":"POST","effect":"mutate"}',
      ),
    };
    const invalidGetEffectRuntime = {
      ...defineRuntimeTool({
        name: 'bad_get_effect_rt',
        description: 'Invalid effect on GET runtime tool.',
        identity: { serviceName: 'bad', action: 'getEffect', method: 'GET' },
        input: z.object({}),
        output: z.object({ ok: z.boolean() }),
        expose: ['MCP'],
        handler: () => ({ ok: true }),
      }),
      identity: JSON.parse(
        '{"serviceName":"bad","action":"getEffect","method":"GET","effect":"mutate"}',
      ),
    };
    const invalidHeadEffectRuntime = {
      ...defineRuntimeTool({
        name: 'bad_head_effect_rt',
        description: 'Invalid effect on HEAD runtime tool.',
        identity: { serviceName: 'bad', action: 'headEffect', method: 'HEAD' },
        input: z.object({}),
        output: z.object({ ok: z.boolean() }),
        expose: ['MCP'],
        handler: () => ({ ok: true }),
      }),
      identity: JSON.parse(
        '{"serviceName":"bad","action":"headEffect","method":"HEAD","effect":null}',
      ),
    };
    const malformedRuntimeReport = await checkToolSurface({
      services: [],
      runtimeTools: [
        invalidMethodRuntime,
        missingMethodRuntime,
        invalidEffectRuntime,
        invalidGetEffectRuntime,
        invalidHeadEffectRuntime,
      ],
      noRefs: false,
      outputJsonSchema: false,
      operationEffects: {
        debts: {
          'bad.effect': 'Attempt to excuse invalid effect on POST via debts',
          'bad.getEffect': 'Attempt to excuse invalid effect on GET via debts',
          'bad.headEffect': 'Attempt to excuse invalid effect on HEAD via debts',
          'bad.method': 'Attempt to excuse invalid HTTP method via debts',
          'bad.missing': 'Attempt to excuse missing HTTP method via debts',
        },
      },
    });
    expect(malformedRuntimeReport.ok).toBe(false);
    for (const item of malformedRuntimeReport.checks.operationEffects.findings) {
      expect(() => ToolSurfaceFindingSchema.parse(item)).not.toThrow();
    }
    const malformedBySubject = new Map<string, string[]>();
    for (const item of malformedRuntimeReport.checks.operationEffects.findings) {
      const list = malformedBySubject.get(item.subject) ?? [];
      list.push(item.message);
      malformedBySubject.set(item.subject, list);
    }
    expect([...malformedBySubject.keys()].sort()).toEqual([
      'bad.effect',
      'bad.getEffect',
      'bad.headEffect',
      'bad.method',
      'bad.missing',
    ]);
    expect(
      malformedBySubject.get('bad.effect')?.some((m) => m.includes('invalid effect')),
    ).toBe(true);
    expect(
      malformedBySubject.get('bad.getEffect')?.some((m) => m.includes('invalid effect')),
    ).toBe(true);
    expect(
      malformedBySubject.get('bad.getEffect')?.some((m) => m.includes('getReads')),
    ).toBe(true);
    expect(
      malformedBySubject.get('bad.headEffect')?.some((m) => m.includes('invalid effect')),
    ).toBe(true);
    expect(
      malformedBySubject.get('bad.headEffect')?.some((m) => m.includes('HEAD')),
    ).toBe(true);
    expect(
      malformedBySubject
        .get('bad.method')
        ?.some((m) => m.includes('missing or invalid HTTP method')),
    ).toBe(true);
    expect(
      malformedBySubject
        .get('bad.missing')
        ?.some((m) => m.includes('missing or invalid HTTP method')),
    ).toBe(true);
    expect(
      malformedRuntimeReport.checks.operationEffects.findings.find(
        (item) =>
          item.subject === 'bad.getEffect' && item.message.includes('invalid effect'),
      )?.hint,
    ).toContain('omit effect on GET');
    expect(
      malformedRuntimeReport.checks.operationEffects.findings.find(
        (item) =>
          item.subject === 'bad.headEffect' && item.message.includes('invalid effect'),
      )?.hint,
    ).toContain('omit effect on HEAD');

    // Invalid effect on GET/HEAD also fails under strict operationEffects: true (no debts).
    const strictGetHeadInvalid = await checkToolSurface({
      services: [],
      runtimeTools: [invalidGetEffectRuntime, invalidHeadEffectRuntime],
      noRefs: false,
      outputJsonSchema: false,
      operationEffects: true,
    });
    expect(strictGetHeadInvalid.ok).toBe(false);
    expect(
      strictGetHeadInvalid.checks.operationEffects.findings.map((item) => item.subject),
    ).toEqual(['bad.getEffect', 'bad.headEffect']);
  });
});
