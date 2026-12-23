import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  assertAllowedOptionalPackages,
  assertExportCoverage,
  assertMissingPeerDiagnostic,
  OPTIONAL_PEER_MATRIX,
  observedRuntimeOptionalPeers,
} from '../scripts/consumer-lane/optional-peer-matrix.mjs';

describe('optional peer matrix', () => {
  test('classifies every current public export', () => {
    const manifest = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    );
    expect(() => assertExportCoverage(manifest.exports)).not.toThrow();
    expect(new Set(OPTIONAL_PEER_MATRIX.map((entry) => entry.subpath)).size).toBe(
      Object.keys(manifest.exports).length,
    );
  });

  test('runtime budget failure names the case and forbidden package', () => {
    expect(() =>
      assertAllowedOptionalPackages({
        caseName: 'neutral-runtime',
        kind: 'runtime',
        observed: ['grammy'],
        allowed: [],
      }),
    ).toThrow('neutral-runtime: forbidden runtime package grammy');
  });

  test('declaration budget failure names the case and forbidden type-only package', () => {
    expect(() =>
      assertAllowedOptionalPackages({
        caseName: 'neutral-types',
        kind: 'declaration',
        observed: ['@modelcontextprotocol/server'],
        allowed: [],
      }),
    ).toThrow(
      'neutral-types: forbidden declaration package @modelcontextprotocol/server',
    );
  });

  test('a feature with two absent runtime peers accepts whichever package Node resolves first', () => {
    const expectation = {
      caseName: 'tools-toolkit',
      expected: ['Cannot find package'],
      expectedAny: ["'ai'", "'@modelcontextprotocol/server'"],
    };
    expect(() =>
      assertMissingPeerDiagnostic({
        ...expectation,
        result: {
          failed: true,
          output:
            "Cannot find package '@modelcontextprotocol/server' imported from tools.js",
        },
      }),
    ).not.toThrow();
    expect(() =>
      assertMissingPeerDiagnostic({
        ...expectation,
        result: { failed: true, output: "Cannot find package 'unrelated-peer'" },
      }),
    ).toThrow('tools-toolkit: missing-peer diagnostic mismatch');
  });

  test('ignores transitive optional peers imported only inside an allowed runtime peer while still catching direct stitchkit leaks', () => {
    const optionalPeers = new Set(['@modelcontextprotocol/server', '@opentelemetry/api']);
    const metafile = {
      outputs: { './matrix-mcp-only-leaf.js': { entryPoint: 'matrix-mcp-only-leaf.ts' } },
      inputs: {
        'matrix-mcp-only-leaf.ts': {
          imports: [{ path: 'node_modules/stitchkit/dist/entrypoints/tools/mcp.js' }],
        },
        'node_modules/stitchkit/dist/entrypoints/tools/mcp.js': {
          imports: [{ path: 'node_modules/@modelcontextprotocol/server/dist/index.mjs' }],
        },
        'node_modules/@modelcontextprotocol/server/dist/index.mjs': {
          imports: [{ path: 'node_modules/@opentelemetry/api/build/esm/index.js' }],
        },
        'node_modules/@opentelemetry/api/build/esm/index.js': { imports: [] },
      },
    };

    // Allowed peer's own internal dependency on @opentelemetry/api is not blamed on stitchkit.
    expect(
      observedRuntimeOptionalPeers({
        metafile,
        optionalPeers,
        allowed: ['@modelcontextprotocol/server'],
      }),
    ).toEqual(['@modelcontextprotocol/server']);

    // Negative control: when @modelcontextprotocol/server is NOT allowed, it is still caught.
    expect(
      observedRuntimeOptionalPeers({
        metafile,
        optionalPeers,
        allowed: [],
      }),
    ).toContain('@modelcontextprotocol/server');

    // Negative control: when stitchkit itself imports @opentelemetry/api, it is caught even when MCP is allowed.
    const leakingMetafile = {
      ...metafile,
      inputs: {
        ...metafile.inputs,
        'node_modules/stitchkit/dist/entrypoints/tools/mcp.js': {
          imports: [
            { path: 'node_modules/@modelcontextprotocol/server/dist/index.mjs' },
            { path: 'node_modules/@opentelemetry/api/build/esm/index.js' },
          ],
        },
      },
    };
    expect(
      observedRuntimeOptionalPeers({
        metafile: leakingMetafile,
        optionalPeers,
        allowed: ['@modelcontextprotocol/server'],
      }).sort(),
    ).toEqual(['@modelcontextprotocol/server', '@opentelemetry/api']);
  });
});
