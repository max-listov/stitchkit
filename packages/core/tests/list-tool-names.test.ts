/**
 * `listToolNames` — the tool-name baseline. It must mirror the real mounts
 * exactly (built on `collectTools`): derived + overridden names, expose
 * filters, CLI opt-in, multipart exclusion, stable sort — so a consumer's
 * snapshot test catches a derived-name drift across upgrades.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { z } from 'zod';
import { defineContract } from '../src/entrypoints/contract';
import { implement } from '../src/entrypoints/server';
import {
  defineRuntimeTool,
  listContractToolNames,
  listToolNames,
  summarizeTransports,
} from '../src/entrypoints/tools';
import { projectToolSurface } from '../src/tools/internal/surface-projector';
import * as presentation from '../src/tools/schema/presentation';

const Ok = z.object({ ok: z.boolean() });

const videos = defineContract(
  { prefix: 'videos' },
  {
    list: { method: 'GET', path: '/', desc: 'List videos', output: z.array(z.string()) },
    get: {
      method: 'GET',
      path: '/:id',
      desc: 'Get a video',
      params: z.object({ id: z.string() }),
      output: z.string(),
    },
    transcode: {
      method: 'POST',
      path: '/:id/transcode',
      desc: 'Transcode a video',
      params: z.object({ id: z.string() }),
      expose: ['HTTP', 'MCP', 'AGENT', 'CLI'],
      output: Ok,
      tool: { name: 'transcode_video_now' },
    },
    internal: {
      method: 'POST',
      path: '/internal',
      desc: 'HTTP only',
      expose: ['HTTP'],
      output: Ok,
    },
    mcpOnly: {
      method: 'POST',
      path: '/mcp-only',
      desc: 'MCP only',
      expose: ['MCP'],
      output: Ok,
    },
    upload: {
      method: 'POST',
      path: '/upload',
      desc: 'Upload a video',
      multipart: { files: { file: {} } },
      output: Ok,
    },
  },
);

const analytics = defineContract(
  { prefix: 'analytics' },
  {
    run: { method: 'POST', path: '/run', desc: 'Run analytics', output: Ok },
  },
);

const videoService = implement(videos, {
  list: () => [],
  get: () => 'v',
  transcode: () => ({ ok: true }),
  internal: () => ({ ok: true }),
  mcpOnly: () => ({ ok: true }),
  upload: () => ({ ok: true }),
});

const analyticsService = implement(analytics, {
  run: () => ({ ok: true }),
});

describe('listToolNames', () => {
  const entries = listToolNames({ services: [videoService, analyticsService] });

  test('resolves derived and overridden names with (service, method) identity', () => {
    expect(entries).toEqual([
      {
        kind: 'contract',
        name: 'get_video',
        service: 'videos',
        method: 'get',
        expose: ['MCP', 'AGENT'],
      },
      {
        kind: 'contract',
        name: 'list_videos',
        service: 'videos',
        method: 'list',
        expose: ['MCP', 'AGENT'],
      },
      {
        kind: 'contract',
        name: 'mcp_only_video',
        service: 'videos',
        method: 'mcpOnly',
        expose: ['MCP'],
      },
      {
        kind: 'contract',
        name: 'run_analytics',
        service: 'analytics',
        method: 'run',
        expose: ['MCP', 'AGENT'],
      },
      {
        kind: 'contract',
        name: 'transcode_video_now',
        service: 'videos',
        method: 'transcode',
        expose: ['MCP', 'AGENT', 'CLI'],
      },
    ]);
  });

  test('HTTP-only and multipart endpoints never appear', () => {
    const methods = entries.map((e) => e.method);
    expect(methods).not.toContain('internal');
    expect(methods).not.toContain('upload');
  });

  test('CLI is opt-in — only the endpoint that lists it carries the transport', () => {
    const withCli = entries.filter((e) => e.expose.includes('CLI'));
    expect(withCli.map((e) => e.name)).toEqual(['transcode_video_now']);
  });

  test('output is sorted by name — a stable snapshot shape', () => {
    const names = entries.map((e) => e.name);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
  });
});

describe('listContractToolNames', () => {
  test('matches listToolNames over the implemented services, byte for byte', () => {
    expect(listContractToolNames([videos, analytics])).toEqual(
      listToolNames({ services: [videoService, analyticsService] }),
    );
  });

  test('covers a streaming multipart contract without any handler', () => {
    const media = defineContract(
      { prefix: 'media', scope: 'user' },
      {
        stream: {
          method: 'POST',
          path: '/stream',
          desc: 'Stream upload',
          multipart: { delivery: 'stream' as const, files: { file: {} } },
          output: Ok,
        },
        note: { method: 'POST', path: '/note', desc: 'Add a note', output: Ok },
      },
    );

    const entries = listContractToolNames([media]);
    // The streaming endpoint is never a tool; the plain one is, with no
    // handler ever having been written.
    expect(entries.map((entry) => entry.name)).toEqual(['note_media']);
  });
});

describe('listToolNames and summarizeTransports never build presentation schemas', () => {
  test('120-method surface triggers zero buildToolPresentationSchema and zero z.lazy schema evaluations, with negative control', () => {
    let lazyEvaluations = 0;
    const probedInput = z.lazy(() => {
      lazyEvaluations += 1;
      return z.object({ q: z.string() });
    });
    const probedOutput = z.lazy(() => {
      lazyEvaluations += 1;
      return z.object({ ok: z.boolean() });
    });

    const contracts = Array.from({ length: 20 }, (_, svcIndex) =>
      defineContract(
        { prefix: `svc${svcIndex}` },
        Object.fromEntries(
          Array.from({ length: 6 }, (__, opIndex) => [
            `op${opIndex}`,
            {
              method: 'POST' as const,
              path: `/op-${opIndex}`,
              desc: `Operation ${svcIndex}.${opIndex}`,
              input: probedInput,
              output: probedOutput,
              expose:
                opIndex === 5
                  ? (['HTTP'] as const)
                  : opIndex === 4
                    ? (['HTTP', 'MCP', 'AGENT', 'CLI'] as const)
                    : (['HTTP', 'MCP', 'AGENT'] as const),
            },
          ]),
        ),
      ),
    );
    const services = contracts.map((contract) =>
      implement(
        contract,
        Object.fromEntries(
          Object.keys(contract.endpoints).map((key) => [key, () => ({ ok: true })]),
        ),
      ),
    );
    const runtimeTool = defineRuntimeTool({
      name: 'probe_runtime_tool',
      description: 'Runtime probe',
      identity: {
        serviceName: 'runtime',
        action: 'probe',
        method: 'POST',
        effect: 'read',
      },
      input: z.object({ nested: probedInput }),
      expose: ['MCP', 'AGENT', 'CLI'],
      handler: () => undefined,
    });

    expect(lazyEvaluations).toBe(0);

    const buildSpy = spyOn(presentation, 'buildToolPresentationSchema');
    try {
      const listed = listToolNames({ services, runtimeTools: [runtimeTool] });
      const fromContracts = listContractToolNames(contracts);
      const summary = summarizeTransports({ services, runtimeTools: [runtimeTool] });

      expect(listed).toHaveLength(101);
      expect(fromContracts).toHaveLength(100);
      expect(summary.totals).toEqual({ HTTP: 120, MCP: 101, AGENT: 101, CLI: 21 });
      expect(buildSpy).toHaveBeenCalledTimes(0);
      expect(lazyEvaluations).toBe(0);

      // Snapshot parity against the real surface projection across all tool transports.
      const expectedByKey = new Map<string, (typeof listed)[number]>();
      for (const transport of ['MCP', 'AGENT', 'CLI'] as const) {
        for (const entry of projectToolSurface(
          { services, runtimeTools: [runtimeTool] },
          transport,
          {
            assertNames: false,
            assertUniqueNames: false,
          },
        )) {
          const id = `${entry.kind}\u0000${entry.serviceName}\u0000${entry.action}`;
          const prev = expectedByKey.get(id);
          if (prev) prev.expose.push(transport);
          else {
            expectedByKey.set(id, {
              kind: entry.kind,
              name: entry.name,
              service: entry.serviceName,
              method: entry.action,
              expose: [transport],
            });
          }
        }
      }
      const expected = [...expectedByKey.values()].sort(
        (a, b) => a.name.localeCompare(b.name) || a.service.localeCompare(b.service),
      );
      expect(listed).toEqual(expected);

      // Negative control: projecting schemas actually calls both buildToolPresentationSchema and z.lazy.
      expect(buildSpy.mock.calls.length).toBeGreaterThan(0);
      expect(lazyEvaluations).toBeGreaterThan(0);
    } finally {
      buildSpy.mockRestore();
    }
  });
});
