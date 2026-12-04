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
  ToolSurfaceError,
  writeToolSurfaceBaseline,
} from '../src/entrypoints/testing';
import { createToolInvoker, defineRuntimeTool } from '../src/entrypoints/tools';
import { createMcpHandler } from '../src/entrypoints/tools/mcp';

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

const RecursiveNodeSchema: z.ZodType<{ label: string; child?: { label: string } }> = z.lazy(
  () =>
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
        throw new AppError('CONFLICT', { status: 409, message: 'Note is locked for edits' });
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
      const messages = report.checks.getReads.findings.map((item) => item.message).join('\n');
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
    expect(runtimeReport.checks.cliCallable.findings[0]?.message).toContain('[unavailable]');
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
      report.checks.noRefs.findings.some((item) => item.subject === 'MCP:admin:save__tree'),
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
      invoke: async () => ({ ok: true, exitCode: 0, data: { id: 'n1', title: 'DRIFTED' } }),
    };
    const divergingMcp = {
      fetch: async (req: Request) => {
        const body = (await req.json()) as { id?: number; method?: string };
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
                { type: 'text', text: JSON.stringify({ id: 'n1', title: 'MCP_DRIFTED' }) },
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
    expect(computed.baseline.untypedProperties).toEqual(['list_items__item.untypedField']);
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
      identity: { serviceName: 'notes', action: 'mutateGet', method: 'GET', effect: 'write' },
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
    expect(rtWriteOverlap.checks.getReads.findings[0]?.message).toContain('notes.mutateGet');

    // 2. transportParity catches empty/missing app_error message against expectedMessage and peers.
    const fixture = await buildCleanFixture();
    try {
      const emptyMsgCli = {
        invoke: async () => ({ ok: false, exitCode: 1, code: 'note_locked', message: '' }),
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
        parityReport.checks.transportParity.findings.map((item) => item.message).join('\n'),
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
      context: (auth, globals) => ({ actor: `${auth?.token ?? 'anon'}:${globals.profile}` }),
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
    const adminService = implement(adminContract, { listAudit: () => [{ at: new Date() }] });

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
          agentSchemaBytes: computeToolSurfaceRatchet({ services: [rootService] }).baseline
            .agentSchemaBytes,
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
    const outputSubjects = report.checks.outputJsonSchema.findings.map((item) => item.subject);
    expect(outputSubjects).toContain('/admin.listAudit.output');
    expect(outputSubjects).toContain('admin.runtimeRead.output');

    expect(report.checks.deadReferences.status).toBe('fail');
    const deadMessages = report.checks.deadReferences.findings
      .map((item) => item.message)
      .join('\n');
    expect(deadMessages).toContain('ghost_admin_tool');
    expect(deadMessages).toContain('ghost_runtime_tool');

    expect(report.checks.schemaRatchet.status).toBe('fail');
    expect(report.ratchet?.baseline.untypedProperties).toContain('list_audit__admin.filter');
    expect(report.ratchet?.baseline.untypedProperties).toContain('admin_runtime_read.payload');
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
});
