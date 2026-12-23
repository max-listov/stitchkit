/**
 * Static and structural checks for `checkToolSurface`: GET read-classification
 * registry, reference-free tool input schemas, and JSON Schema-representable
 * outputs.
 */
import { z } from 'zod';
import { isReadOnlyOperation } from '../contract/operation-read';
import { compareCodeUnits } from '../internal/canonical-json';
import { isRecord } from '../internal/typed';
import { toJsonSchema } from '../json-schema/json-schema';
import type { MethodDef, ServiceDef } from '../server/types';
import {
  projectToolSurface,
  type SurfaceRuntimeToolDefinition,
  type SurfaceToolExtension,
  type ToolInputProjection,
} from '../tools/internal/surface-projector';

/** Closed vocabulary of checks owned by {@link checkToolSurface}. */
export const TOOL_SURFACE_CHECK_NAMES = [
  'getReads',
  'cliCallable',
  'noRefs',
  'outputJsonSchema',
  'transportParity',
  'deadReferences',
  'schemaRatchet',
  'operationEffects',
] as const;

/** Zod enum schema for {@link ToolSurfaceCheckName}. */
export const ToolSurfaceCheckNameSchema = z.enum(TOOL_SURFACE_CHECK_NAMES);

/** One named check within {@link checkToolSurface}. */
export type ToolSurfaceCheckName = z.infer<typeof ToolSurfaceCheckNameSchema>;

/** One actionable finding returned by {@link checkToolSurface}. */
export const ToolSurfaceFindingSchema = z.strictObject({
  check: ToolSurfaceCheckNameSchema,
  subject: z.string().min(1),
  message: z.string().min(1),
  hint: z.string().min(1).optional(),
});

/** One actionable finding returned by {@link checkToolSurface}. */
export type ToolSurfaceFinding = z.infer<typeof ToolSurfaceFindingSchema>;

/**
 * Registry of audited `GET` operations: every `GET` without `effect: 'write'`
 * lives in `reads` (verified read-only) or in `debts` (explicitly marked
 * `readOnlyHint: false` without `effect`, paired with a non-empty reason).
 */
export const ToolSurfaceGetReadsRegistrySchema = z.strictObject({
  reads: z.array(z.string()),
  debts: z.record(z.string(), z.string()).default({}),
});

/** Input shape for the audited `GET` registry checked by `getReads`. */
export type ToolSurfaceGetReadsRegistry = z.input<
  typeof ToolSurfaceGetReadsRegistrySchema
>;

/** Configuration for the `getReads` check. */
export interface ToolSurfaceGetReadsConfig {
  /** Audited registry of `GET` operations (`service.action`). */
  readonly registry: ToolSurfaceGetReadsRegistry;
}

/** Projection options mirrored from the live MCP/AGENT mounts. */
export interface ToolSurfaceProjectionOptions extends ToolInputProjection {
  readonly extend?: SurfaceToolExtension;
}

/** One named MCP surface checked across `checkToolSurface` gates. */
export interface ToolSurfaceMcpSurface {
  readonly services?: readonly ServiceDef[];
  readonly runtimeTools?: readonly SurfaceRuntimeToolDefinition[];
  readonly projection?: ToolSurfaceProjectionOptions;
}

function finding(
  check: ToolSurfaceCheckName,
  subject: string,
  message: string,
  hint?: string,
): ToolSurfaceFinding {
  return { check, subject, message, ...(hint !== undefined && { hint }) };
}

/**
 * Collect every deduplicated contract + runtime operation across the root
 * surface and any named `mcpSurfaces`, keyed by canonical `service.action`.
 */
export function collectSurfaceOperations(
  services: readonly ServiceDef[],
  runtimeTools: readonly SurfaceRuntimeToolDefinition[],
  mcpSurfaces?: Readonly<Record<string, ToolSurfaceMcpSurface>>,
): Array<{
  readonly key: string;
  readonly kind: 'contract' | 'runtime';
  readonly service: ServiceDef | undefined;
  readonly methodDef: MethodDef | undefined;
  readonly runtimeDef: SurfaceRuntimeToolDefinition | undefined;
}> {
  const operations: Array<{
    readonly key: string;
    readonly kind: 'contract' | 'runtime';
    readonly service: ServiceDef | undefined;
    readonly methodDef: MethodDef | undefined;
    readonly runtimeDef: SurfaceRuntimeToolDefinition | undefined;
  }> = [];
  const seenKeys = new Set<string>();
  const add = (
    svcList: readonly ServiceDef[],
    rtList: readonly SurfaceRuntimeToolDefinition[],
  ): void => {
    for (const service of svcList) {
      for (const [action, methodDef] of Object.entries(service.methods)) {
        const key = `${methodDef.serviceName}.${action}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        operations.push({
          key,
          kind: 'contract',
          service,
          methodDef,
          runtimeDef: undefined,
        });
      }
    }
    for (const runtimeDef of rtList) {
      const key = `${runtimeDef.identity.serviceName}.${runtimeDef.identity.action}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      operations.push({
        key,
        kind: 'runtime',
        service: undefined,
        methodDef: undefined,
        runtimeDef,
      });
    }
  };

  add(services, runtimeTools);
  for (const surfaceName of Object.keys(mcpSurfaces ?? {}).sort(compareCodeUnits)) {
    const surface = mcpSurfaces?.[surfaceName];
    if (!surface) continue;
    add(surface.services ?? [], surface.runtimeTools ?? []);
  }
  return operations.sort((left, right) => compareCodeUnits(left.key, right.key));
}

/** Check 1: every `GET` belongs in exactly one bucket (`reads`, `effect: 'write'`, or `debts`). */
export function runGetReadsCheck(
  services: readonly ServiceDef[],
  runtimeTools: readonly SurfaceRuntimeToolDefinition[],
  config: ToolSurfaceGetReadsConfig,
  mcpSurfaces?: Readonly<Record<string, ToolSurfaceMcpSurface>>,
): ToolSurfaceFinding[] {
  const findings: ToolSurfaceFinding[] = [];
  const parsed = ToolSurfaceGetReadsRegistrySchema.safeParse(config.registry);
  if (!parsed.success) {
    const details = parsed.error.issues.map((issue) => issue.message).join('; ');
    return [finding('getReads', 'registry', `Invalid GET reads registry: ${details}`)];
  }

  const reads = new Set<string>();
  for (const entry of parsed.data.reads) {
    if (reads.has(entry)) {
      findings.push(
        finding('getReads', entry, `Duplicate entry "${entry}" in GET reads registry`),
      );
    }
    reads.add(entry);
  }
  const debts = parsed.data.debts;

  for (const [entry, reason] of Object.entries(debts)) {
    if (reason.trim().length === 0) {
      findings.push(
        finding('getReads', entry, `GET debt "${entry}" must state a non-empty reason`),
      );
    }
    if (reads.has(entry)) {
      findings.push(
        finding(
          'getReads',
          entry,
          `GET operation "${entry}" appears in both reads and debts`,
        ),
      );
    }
  }

  const liveGets = new Set<string>();
  for (const op of collectSurfaceOperations(services, runtimeTools, mcpSurfaces)) {
    const httpMethod = op.methodDef
      ? op.methodDef.method
      : op.runtimeDef?.identity.method;
    if (httpMethod !== 'GET') continue;
    liveGets.add(op.key);
    const effect = op.methodDef ? op.methodDef.effect : op.runtimeDef?.identity.effect;
    const annotations = op.methodDef
      ? op.methodDef.annotations
      : op.runtimeDef?.annotations;
    const inReads = reads.has(op.key);
    const inDebts = Object.hasOwn(debts, op.key);

    if (effect === 'write') {
      if (inReads || inDebts) {
        findings.push(
          finding(
            'getReads',
            op.key,
            `GET operation "${op.key}" declares effect: 'write' and must not also be listed in reads/debts`,
          ),
        );
      }
      continue;
    }

    if (!isReadOnlyOperation({ method: 'GET', effect, annotations })) {
      if (inReads) {
        findings.push(
          finding(
            'getReads',
            op.key,
            `Non-read-only GET "${op.key}" must be in debts, not reads`,
          ),
        );
      }
      if (!inDebts) {
        findings.push(
          finding(
            'getReads',
            op.key,
            `Non-read-only GET "${op.key}" without effect: 'write' is missing a reasoned entry in debts`,
          ),
        );
      }
      continue;
    }

    if (inDebts) {
      findings.push(
        finding(
          'getReads',
          op.key,
          `Read-only GET "${op.key}" must move from debts to reads`,
        ),
      );
    } else if (!inReads) {
      findings.push(
        finding(
          'getReads',
          op.key,
          `GET operation "${op.key}" is missing from audited reads (or declare effect: 'write')`,
        ),
      );
    }
  }

  for (const entry of [...reads].sort(compareCodeUnits)) {
    if (!liveGets.has(entry)) {
      findings.push(finding('getReads', entry, `Stale GET reads entry "${entry}"`));
    }
  }
  for (const entry of Object.keys(debts).sort(compareCodeUnits)) {
    if (!liveGets.has(entry)) {
      findings.push(finding('getReads', entry, `Stale GET debt entry "${entry}"`));
    }
  }
  return findings;
}

function findSchemaRefKeywords(
  value: unknown,
  path = '',
): Array<{ path: string; keyword: string }> {
  if (Array.isArray(value)) {
    return value.flatMap((entry, index) =>
      findSchemaRefKeywords(entry, `${path}[${index}]`),
    );
  }
  if (!isRecord(value)) return [];
  const hits: Array<{ path: string; keyword: string }> = [];
  for (const [key, child] of Object.entries(value)) {
    const nextPath = path ? `${path}.${key}` : key;
    if (key === '$ref' || key === '$defs' || key === 'definitions') {
      hits.push({ path: nextPath, keyword: key });
    }
    hits.push(...findSchemaRefKeywords(child, nextPath));
  }
  return hits;
}

/** Check 3: advertised MCP and AGENT input schemas carry zero `$ref`, `$defs`, or `definitions`. */
export function runNoRefsCheck(options: {
  readonly services: readonly ServiceDef[];
  readonly runtimeTools: readonly SurfaceRuntimeToolDefinition[];
  readonly mcpProjection?: ToolSurfaceProjectionOptions;
  readonly agentProjection?: ToolSurfaceProjectionOptions;
  readonly mcpSurfaces?: Readonly<Record<string, ToolSurfaceMcpSurface>>;
}): ToolSurfaceFinding[] {
  const findings: ToolSurfaceFinding[] = [];
  const inspect = (
    label: string,
    transport: 'MCP' | 'AGENT',
    services: readonly ServiceDef[],
    runtimeTools: readonly SurfaceRuntimeToolDefinition[],
    projection: ToolSurfaceProjectionOptions | undefined,
  ): void => {
    let projected: ReturnType<typeof projectToolSurface>;
    try {
      projected = projectToolSurface(
        { services, runtimeTools },
        transport,
        projection
          ? {
              extend: projection.extend,
              flattenUnionInput: projection.flattenUnionInput,
              inputRecursionDepth: projection.inputRecursionDepth,
              inputNestingDepth: projection.inputNestingDepth,
            }
          : {},
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      findings.push(
        finding('noRefs', label, `${label} surface projection threw: ${msg}`),
      );
      return;
    }

    for (const tool of projected) {
      const hits = findSchemaRefKeywords(tool.presentationSchema);
      if (hits.length === 0) continue;
      const summary = hits
        .slice(0, 5)
        .map((hit) => `${hit.keyword} at ${hit.path}`)
        .join(', ');
      findings.push(
        finding(
          'noRefs',
          `${label}:${tool.name}`,
          `${label} tool "${tool.name}" input schema still contains references (${summary})`,
          'Set tool.inputRecursionDepth on the endpoint or inputRecursionDepth on the surface projection to inline $ref/$defs.',
        ),
      );
    }
  };

  if (options.mcpSurfaces && Object.keys(options.mcpSurfaces).length > 0) {
    for (const surfaceName of Object.keys(options.mcpSurfaces).sort(compareCodeUnits)) {
      const surface = options.mcpSurfaces[surfaceName];
      if (!surface) continue;
      inspect(
        `MCP:${surfaceName}`,
        'MCP',
        surface.services ?? options.services,
        surface.runtimeTools ?? options.runtimeTools,
        surface.projection ?? options.mcpProjection,
      );
    }
  } else {
    inspect('MCP', 'MCP', options.services, options.runtimeTools, options.mcpProjection);
  }
  inspect(
    'AGENT',
    'AGENT',
    options.services,
    options.runtimeTools,
    options.agentProjection,
  );
  return findings;
}

/** Check 4: every operation's `output` and `toolView.output` converts cleanly via `toJsonSchema(..., 'output', 'throw')`. */
export function runOutputJsonSchemaCheck(
  services: readonly ServiceDef[],
  runtimeTools: readonly SurfaceRuntimeToolDefinition[],
  mcpSurfaces?: Readonly<Record<string, ToolSurfaceMcpSurface>>,
): ToolSurfaceFinding[] {
  const findings: ToolSurfaceFinding[] = [];
  for (const op of collectSurfaceOperations(services, runtimeTools, mcpSurfaces)) {
    const output = op.methodDef ? op.methodDef.outputSchema : op.runtimeDef?.output;
    if (output) {
      try {
        toJsonSchema(output, 'output', 'throw');
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        findings.push(
          finding(
            'outputJsonSchema',
            `${op.key}.output`,
            `"${op.key}" output invalid: ${msg}`,
          ),
        );
      }
    }
    const viewOutput = op.methodDef?.toolView?.output;
    if (viewOutput) {
      try {
        toJsonSchema(viewOutput, 'output', 'throw');
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        findings.push(
          finding(
            'outputJsonSchema',
            `${op.key}.toolView.output`,
            `"${op.key}" toolView.output invalid: ${msg}`,
          ),
        );
      }
    }
  }
  return findings;
}
