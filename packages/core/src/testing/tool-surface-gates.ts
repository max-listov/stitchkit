/**
 * Unified tool-surface gate primitive for `stitchkit/testing`.
 *
 * Brings the eight recurring application surface checks under one contract-first,
 * peer-free entry point (`checkToolSurface` / `assertToolSurface`):
 * 1. `getReads` — audited GET classification registry (`reads`, `effect: 'write'`, or `debts`).
 * 2. `cliCallable` — CLI boot and zero `[unavailable]` commands (`createCliSession` + `buildManagedSurface`).
 * 3. `noRefs` — zero `$ref` / `$defs` / `definitions` in advertised MCP and AGENT inputs.
 * 4. `outputJsonSchema` — every operation's `output` and `toolView.output` converts to JSON Schema.
 * 5. `transportParity` — HTTP, MCP, AGENT, and CLI agree on wire data, app errors, and validation codes.
 * 6. `deadReferences` — tool-name tokens in prose/descriptions resolve to live tools or live ignores.
 * 7. `schemaRatchet` — strict bidirectional baseline equality for `agentSchemaBytes`, untyped properties, and list envelopes.
 * 8. `operationEffects` — explicit `effect: 'read' | 'write'` on every `POST`/`PUT`/`PATCH`/`DELETE` operation (`true` or reasoned ratchet `debts`).
 */
import type { ServiceDef } from '../server/types';
import type { SurfaceRuntimeToolDefinition } from '../tools/internal/surface-projector';
import {
  runGetReadsCheck,
  runNoRefsCheck,
  runOutputJsonSchemaCheck,
  TOOL_SURFACE_CHECK_NAMES,
  type ToolSurfaceCheckName,
  ToolSurfaceCheckNameSchema,
  type ToolSurfaceFinding,
  ToolSurfaceFindingSchema,
  type ToolSurfaceGetReadsConfig,
  type ToolSurfaceGetReadsRegistry,
  ToolSurfaceGetReadsRegistrySchema,
  type ToolSurfaceMcpSurface,
  type ToolSurfaceProjectionOptions,
} from './tool-surface-checks';
import {
  runCliCallableCheck,
  type ToolSurfaceCliCallableConfig,
  type ToolSurfaceCliConfig,
} from './tool-surface-cli-callable';
import {
  runDeadReferencesCheck,
  type ToolSurfaceDeadReferencesConfig,
} from './tool-surface-dead-refs';
import {
  runOperationEffectsCheck,
  type ToolSurfaceOperationEffectsConfig,
} from './tool-surface-effects';
import {
  runTransportParityCheck,
  type ToolSurfaceAgentParityTarget,
  type ToolSurfaceCliParityTarget,
  type ToolSurfaceHttpParityTarget,
  type ToolSurfaceMcpParityTarget,
  type ToolSurfaceParityCase,
  type ToolSurfaceParityConfig,
  type ToolSurfaceParityTransport,
} from './tool-surface-parity';
import {
  computeToolSurfaceRatchet,
  runSchemaRatchetCheck,
  type ToolSurfaceRatchetBaseline,
  ToolSurfaceRatchetBaselineSchema,
  type ToolSurfaceRatchetConfig,
  type ToolSurfaceRatchetSnapshot,
  writeToolSurfaceBaseline,
} from './tool-surface-ratchet';

export {
  computeToolSurfaceRatchet,
  TOOL_SURFACE_CHECK_NAMES,
  type ToolSurfaceAgentParityTarget,
  type ToolSurfaceCheckName,
  ToolSurfaceCheckNameSchema,
  type ToolSurfaceCliCallableConfig,
  type ToolSurfaceCliConfig,
  type ToolSurfaceCliParityTarget,
  type ToolSurfaceDeadReferencesConfig,
  type ToolSurfaceFinding,
  ToolSurfaceFindingSchema,
  type ToolSurfaceGetReadsConfig,
  type ToolSurfaceGetReadsRegistry,
  ToolSurfaceGetReadsRegistrySchema,
  type ToolSurfaceHttpParityTarget,
  type ToolSurfaceMcpParityTarget,
  type ToolSurfaceMcpSurface,
  type ToolSurfaceOperationEffectsConfig,
  type ToolSurfaceParityCase,
  type ToolSurfaceParityConfig,
  type ToolSurfaceParityTransport,
  type ToolSurfaceProjectionOptions,
  type ToolSurfaceRatchetBaseline,
  ToolSurfaceRatchetBaselineSchema,
  type ToolSurfaceRatchetConfig,
  type ToolSurfaceRatchetSnapshot,
  writeToolSurfaceBaseline,
};

/** Configuration for {@link checkToolSurface} and {@link assertToolSurface}. */
export interface ToolSurfaceCheckConfig {
  /** Contract services mounted by the application. */
  readonly services: readonly ServiceDef[];
  /** Optional runtime tools exposed alongside contract services. */
  readonly runtimeTools?: readonly SurfaceRuntimeToolDefinition[];
  /** MCP input projection mirroring the live MCP mount (`extend`, `flattenUnionInput`, `inputRecursionDepth`, `inputNestingDepth`). */
  readonly mcpProjection?: ToolSurfaceProjectionOptions;
  /** AGENT input projection mirroring the live agent mount. */
  readonly agentProjection?: ToolSurfaceProjectionOptions;
  /** Named finite MCP surfaces when the application serves more than one MCP surface. */
  readonly mcpSurfaces?: Readonly<Record<string, ToolSurfaceMcpSurface>>;
  /** Check 1: audited GET reads/debts registry. Skipped when omitted. */
  readonly getReads?: ToolSurfaceGetReadsConfig;
  /** Check 2: CLI startup and `[unavailable]` command audit. Skipped when omitted. */
  readonly cliCallable?: ToolSurfaceCliCallableConfig;
  /** Check 3: forbid `$ref`/`$defs`/`definitions` in MCP and AGENT input schemas. Default `true`. */
  readonly noRefs?: boolean;
  /** Check 4: verify every `output` and `toolView.output` converts to JSON Schema. Default `true`. */
  readonly outputJsonSchema?: boolean;
  /** Check 5: cross-transport parity cases across HTTP, MCP, AGENT, and CLI. Skipped when omitted. */
  readonly transportParity?: ToolSurfaceParityConfig;
  /** Check 6: scan text globs/sources/descriptions for unknown tool names. Skipped when omitted. */
  readonly deadReferences?: ToolSurfaceDeadReferencesConfig;
  /** Check 7: strict bidirectional equality against a persisted ratchet baseline. Skipped when omitted. */
  readonly schemaRatchet?: ToolSurfaceRatchetConfig;
  /** Check 8: require explicit `effect: 'read' | 'write'` on every `POST`/`PUT`/`PATCH`/`DELETE` operation (`true` for zero debts, or `{ debts }` ratchet). Skipped when omitted. */
  readonly operationEffects?: true | ToolSurfaceOperationEffectsConfig;
}

/** Per-check execution result inside {@link ToolSurfaceCheckReport}. */
export interface ToolSurfaceCheckOutcome {
  readonly status: 'pass' | 'fail' | 'skipped';
  readonly findings: readonly ToolSurfaceFinding[];
}

/** Full structured report returned by {@link checkToolSurface}. */
export interface ToolSurfaceCheckReport {
  readonly ok: boolean;
  readonly checks: Readonly<Record<ToolSurfaceCheckName, ToolSurfaceCheckOutcome>>;
  readonly findings: readonly ToolSurfaceFinding[];
  readonly ratchet?: ToolSurfaceRatchetSnapshot;
}

/** Format a {@link ToolSurfaceCheckReport} into a concise multi-line diagnostic string. */
export function formatToolSurfaceReport(report: ToolSurfaceCheckReport): string {
  if (report.ok) return 'Tool surface checks passed (0 findings).';
  const lines: string[] = [
    `Tool surface check failed (${report.findings.length} finding${report.findings.length === 1 ? '' : 's'}):`,
  ];
  for (const name of TOOL_SURFACE_CHECK_NAMES) {
    const outcome = report.checks[name];
    if (outcome.status !== 'fail') continue;
    lines.push(`- [${name}] (${outcome.findings.length}):`);
    for (const item of outcome.findings) {
      const suffix = item.hint ? ` — ${item.hint}` : '';
      lines.push(`  • ${item.subject}: ${item.message}${suffix}`);
    }
  }
  return lines.join('\n');
}

/** Error thrown by {@link assertToolSurface} when one or more tool-surface checks fail. */
export class ToolSurfaceError extends Error {
  readonly report: ToolSurfaceCheckReport;

  constructor(report: ToolSurfaceCheckReport) {
    super(formatToolSurfaceReport(report));
    this.name = 'ToolSurfaceError';
    this.report = report;
  }
}

function outcomeOf(findings: readonly ToolSurfaceFinding[]): ToolSurfaceCheckOutcome {
  return { status: findings.length === 0 ? 'pass' : 'fail', findings };
}

/** Run every enabled tool-surface check and return a structured report without throwing. */
export async function checkToolSurface(
  config: ToolSurfaceCheckConfig,
): Promise<ToolSurfaceCheckReport> {
  const runtimeTools = config.runtimeTools ?? [];
  const skipped: ToolSurfaceCheckOutcome = { status: 'skipped', findings: [] };

  const getReadsOutcome = config.getReads
    ? outcomeOf(
        runGetReadsCheck(
          config.services,
          runtimeTools,
          config.getReads,
          config.mcpSurfaces,
        ),
      )
    : skipped;

  const cliCallableOutcome = config.cliCallable
    ? outcomeOf(await runCliCallableCheck(config.cliCallable))
    : skipped;

  const noRefsOutcome =
    config.noRefs === false
      ? skipped
      : outcomeOf(
          runNoRefsCheck({
            services: config.services,
            runtimeTools,
            mcpProjection: config.mcpProjection,
            agentProjection: config.agentProjection,
            mcpSurfaces: config.mcpSurfaces,
          }),
        );

  const outputJsonSchemaOutcome =
    config.outputJsonSchema === false
      ? skipped
      : outcomeOf(
          runOutputJsonSchemaCheck(config.services, runtimeTools, config.mcpSurfaces),
        );

  const transportParityOutcome = config.transportParity
    ? outcomeOf(await runTransportParityCheck(config.services, config.transportParity))
    : skipped;

  const deadReferencesOutcome = config.deadReferences
    ? outcomeOf(
        await runDeadReferencesCheck({
          services: config.services,
          runtimeTools,
          mcpSurfaces: config.mcpSurfaces,
          config: config.deadReferences,
        }),
      )
    : skipped;

  let schemaRatchetOutcome: ToolSurfaceCheckOutcome = skipped;
  let ratchet: ToolSurfaceRatchetSnapshot | undefined;
  if (config.schemaRatchet) {
    const result = await runSchemaRatchetCheck({
      services: config.services,
      runtimeTools,
      agentProjection: config.agentProjection,
      mcpProjection: config.mcpProjection,
      mcpSurfaces: config.mcpSurfaces,
      config: config.schemaRatchet,
    });
    schemaRatchetOutcome = outcomeOf(result.findings);
    ratchet = result.snapshot;
  }

  const operationEffectsOutcome =
    config.operationEffects !== undefined
      ? outcomeOf(
          runOperationEffectsCheck(
            config.services,
            runtimeTools,
            config.operationEffects,
            config.mcpSurfaces,
          ),
        )
      : skipped;

  const checks: Record<ToolSurfaceCheckName, ToolSurfaceCheckOutcome> = {
    getReads: getReadsOutcome,
    cliCallable: cliCallableOutcome,
    noRefs: noRefsOutcome,
    outputJsonSchema: outputJsonSchemaOutcome,
    transportParity: transportParityOutcome,
    deadReferences: deadReferencesOutcome,
    schemaRatchet: schemaRatchetOutcome,
    operationEffects: operationEffectsOutcome,
  };

  const findings = TOOL_SURFACE_CHECK_NAMES.flatMap((name) => checks[name].findings);
  return {
    ok: findings.length === 0,
    checks,
    findings,
    ...(ratchet !== undefined && { ratchet }),
  };
}

/** Run {@link checkToolSurface} and throw {@link ToolSurfaceError} if any check fails. */
export async function assertToolSurface(
  config: ToolSurfaceCheckConfig,
): Promise<ToolSurfaceCheckReport> {
  const report = await checkToolSurface(config);
  if (!report.ok) throw new ToolSurfaceError(report);
  return report;
}
