// biome-ignore-all lint/plugin/no-unapproved-dynamic-import: an installed entrypoint is loaded inside the check that judges how it loads.
/**
 * Node-runtime smoke for `stitchkit/testing` `checkToolSurface` /
 * `assertToolSurface` / `computeToolSurfaceRatchet` / `writeToolSurfaceBaseline`.
 *
 * Proves that the portable `node:fs/promises` glob walker, atomic baseline
 * writer, and all static checks execute cleanly under real Node (not Bun).
 */
import assert from 'node:assert';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export async function runToolSurfaceNodeSmoke() {
  const { defineContract } = await import('stitchkit');
  const { implement } = await import('stitchkit/node');
  const {
    assertToolSurface,
    checkToolSurface,
    computeToolSurfaceRatchet,
    writeToolSurfaceBaseline,
  } = await import('stitchkit/testing');
  const { z } = await import('zod');

  const contract = defineContract(
    { prefix: '/items' },
    {
      list: {
        method: 'GET',
        path: '/',
        desc: 'List items via list__item.',
        expose: ['HTTP', 'MCP', 'AGENT'],
        input: z.object({ tag: z.string().optional() }),
        output: z.object({ items: z.array(z.object({ id: z.string() })) }),
      },
    },
  );
  const service = implement(contract, {
    list: () => ({ items: [{ id: 'i1' }] }),
  });

  const adminContract = defineContract(
    { prefix: '/admin' },
    {
      status: {
        method: 'GET',
        path: '/status',
        desc: 'Admin status via status__admin.',
        expose: ['MCP'],
        output: z.object({ ok: z.boolean() }),
      },
    },
  );
  const adminService = implement(adminContract, {
    status: () => ({ ok: true }),
  });

  const root = await mkdtemp(join(tmpdir(), 'stitchkit-node-surface-'));
  try {
    const promptsDir = join(root, 'prompts');
    await mkdir(promptsDir, { recursive: true });
    await writeFile(
      join(promptsDir, 'guide.md'),
      'Use list__item and status__admin. Ignore placeholder_token.\n',
    );

    const baselinePath = join(root, 'ratchet.json');
    const ratchet = computeToolSurfaceRatchet({
      services: [service],
      mcpSurfaces: { admin: { services: [adminService] } },
    });
    await writeToolSurfaceBaseline(baselinePath, ratchet.baseline);

    const clean = await assertToolSurface({
      services: [service],
      mcpSurfaces: { admin: { services: [adminService] } },
      getReads: { registry: { reads: ['/items.list', '/admin.status'] } },
      deadReferences: {
        cwd: root,
        globs: ['prompts/**/*.md'],
        ignore: { placeholder_token: 'Smoke documentation placeholder' },
      },
      schemaRatchet: { baseline: { path: baselinePath } },
    });
    assert.equal(clean.ok, true, 'checkToolSurface clean run under Node must pass');
    assert.equal(clean.checks.getReads.status, 'pass');
    assert.equal(clean.checks.noRefs.status, 'pass');
    assert.equal(clean.checks.outputJsonSchema.status, 'pass');
    assert.equal(clean.checks.deadReferences.status, 'pass');
    assert.equal(clean.checks.schemaRatchet.status, 'pass');

    // Negative control: planted dead reference and drifted ratchet must fail under Node.
    const failed = await checkToolSurface({
      services: [service],
      mcpSurfaces: { admin: { services: [adminService] } },
      getReads: { registry: { reads: ['/items.list'] } },
      deadReferences: {
        cwd: root,
        globs: ['prompts/**/*.md'],
        sources: { 'bad.md': 'Calls missing_node_tool.' },
        ignore: { placeholder_token: 'Smoke documentation placeholder' },
      },
      schemaRatchet: {
        baseline: {
          agentSchemaBytes: ratchet.baseline.agentSchemaBytes + 1,
          untypedProperties: [],
          envelopeViolations: [],
        },
      },
    });
    assert.equal(
      failed.ok,
      false,
      'checkToolSurface negative control under Node must fail',
    );
    assert.equal(failed.checks.getReads.status, 'fail');
    assert.equal(failed.checks.deadReferences.status, 'fail');
    assert.equal(failed.checks.schemaRatchet.status, 'fail');
    console.log('checkToolSurface portable Node smoke: OK');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
