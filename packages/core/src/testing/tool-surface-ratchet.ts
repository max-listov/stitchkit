/**
 * Schema ratchet check (`schemaRatchet`) and atomic baseline writer for
 * `checkToolSurface`.
 *
 * Measures `agentSchemaBytes`, untyped input properties (excluding paths opened
 * intentionally by `inputNestingDepth`), and output envelope violations through
 * public JSON Schema conversion (`toJsonSchema`, never private Zod internals).
 * Compares strictly on bidirectional equality so both regressions and forgotten
 * improvements fail loudly with the update command.
 */
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { writeFileAtomic } from '../internal/atomic-file';
import { compareCodeUnits } from '../internal/canonical-json';
import { isRecord } from '../internal/typed';
import { toJsonSchema } from '../json-schema/json-schema';
import type { ServiceDef } from '../server/types';
import {
  projectToolSurface,
  type SurfaceRuntimeToolDefinition,
} from '../tools/internal/surface-projector';
import { buildToolPresentationSchema } from '../tools/schema/presentation';
import { findUntypedProperties } from '../tools/schema/untyped-properties';
import {
  collectSurfaceOperations,
  type ToolSurfaceFinding,
  type ToolSurfaceMcpSurface,
  type ToolSurfaceProjectionOptions,
} from './tool-surface-checks';

/** Exact persisted ratchet baseline schema (`strictObject`, deterministic keys). */
export const ToolSurfaceRatchetBaselineSchema = z.strictObject({
  agentSchemaBytes: z.number().int().nonnegative(),
  untypedProperties: z.array(z.string()),
  envelopeViolations: z.array(z.string()),
});

/** Persisted schema-ratchet baseline compared by `schemaRatchet`. */
export type ToolSurfaceRatchetBaseline = z.infer<typeof ToolSurfaceRatchetBaselineSchema>;

/** Computed ratchet measurement plus diagnostic breakdown of heaviest tools. */
export interface ToolSurfaceRatchetSnapshot {
  readonly baseline: ToolSurfaceRatchetBaseline;
  readonly topTools: readonly { readonly name: string; readonly bytes: number }[];
}

/** Configuration for the `schemaRatchet` check. */
export interface ToolSurfaceRatchetConfig {
  /** Inline baseline or path to a JSON baseline file on disk. */
  readonly baseline: ToolSurfaceRatchetBaseline | { readonly path: string };
  /** Shell command shown in mismatch hints so developers know how to refresh the baseline. */
  readonly updateCommand?: string;
  /** Property paths (`<toolName>.<path>`) intentionally excluded from untyped tracking. */
  readonly allowUntyped?: readonly string[];
  /** Override which operations must return a `{ items: [...] }` list envelope. */
  readonly isListOperation?: (operation: {
    readonly key: string;
    readonly action: string;
    readonly toolName?: string;
  }) => boolean;
}

const DEFAULT_UPDATE_HINT = 'Run the baseline update script and commit the updated JSON.';

function utf8Length(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

function defaultIsListOperation(op: {
  readonly action: string;
  readonly toolName?: string;
}): boolean {
  if (
    op.action === 'list' ||
    /^list[A-Z_]/.test(op.action) ||
    /_list$|List$/.test(op.action)
  ) {
    return true;
  }
  if (op.toolName && (/^list_/.test(op.toolName) || /_list$/.test(op.toolName))) {
    return true;
  }
  return false;
}

function inspectEnvelope(
  schema: z.ZodType,
  subject: string,
  mustBeListEnvelope: boolean,
): string[] {
  const json = toJsonSchema(schema, 'output', 'any');
  const violations: string[] = [];
  if (json.type === 'array') {
    violations.push(`${subject}: root output must be an object envelope, not a bare array`);
    return violations;
  }
  if (!mustBeListEnvelope) return violations;

  const properties = isRecord(json.properties) ? json.properties : undefined;
  const itemsProp = properties?.items;
  const hasArrayItems =
    isRecord(itemsProp) &&
    (itemsProp.type === 'array' ||
      (Array.isArray(itemsProp.anyOf) &&
        itemsProp.anyOf.some((branch) => isRecord(branch) && branch.type === 'array')));
  if (json.type !== 'object' || !hasArrayItems) {
    violations.push(
      `${subject}: list operation must return an object envelope with an array "items" property`,
    );
  }
  return violations;
}

/**
 * Compute the deterministic ratchet metrics for a tool surface.
 *
 * Uses `buildToolPresentationSchema({ onInputNestingOpened })` so properties
 * intentionally opened by `inputNestingDepth` are not miscounted as untyped,
 * and inspects output envelopes strictly via `toJsonSchema(..., 'output', 'any')`.
 */
export function computeToolSurfaceRatchet(options: {
  readonly services: readonly ServiceDef[];
  readonly runtimeTools?: readonly SurfaceRuntimeToolDefinition[];
  readonly agentProjection?: ToolSurfaceProjectionOptions;
  readonly mcpProjection?: ToolSurfaceProjectionOptions;
  readonly mcpSurfaces?: Readonly<Record<string, ToolSurfaceMcpSurface>>;
  readonly allowUntyped?: readonly string[];
  readonly isListOperation?: ToolSurfaceRatchetConfig['isListOperation'];
}): ToolSurfaceRatchetSnapshot {
  const runtimeTools = options.runtimeTools ?? [];
  const allowedUntyped = new Set(options.allowUntyped ?? []);
  const isList = options.isListOperation ?? defaultIsListOperation;

  const agentTools = projectToolSurface(
    { services: options.services, runtimeTools },
    'AGENT',
    options.agentProjection
      ? {
          extend: options.agentProjection.extend,
          flattenUnionInput: options.agentProjection.flattenUnionInput,
          inputRecursionDepth: options.agentProjection.inputRecursionDepth,
          inputNestingDepth: options.agentProjection.inputNestingDepth,
        }
      : {},
  );

  const sizes: Array<{ name: string; bytes: number }> = [];
  let agentSchemaBytes = 0;
  const untypedSet = new Set<string>();

  const collectUntyped = (
    transport: 'AGENT' | 'MCP',
    services: readonly ServiceDef[],
    surfaceRuntimeTools: readonly SurfaceRuntimeToolDefinition[],
    projection: ToolSurfaceProjectionOptions | undefined,
  ): void => {
    const projected = projectToolSurface(
      { services, runtimeTools: surfaceRuntimeTools },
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
    for (const tool of projected) {
      const opened = new Set<string>();
      const schema =
        tool.kind === 'contract'
          ? buildToolPresentationSchema({
              paramsSchema: tool.source.paramsSchema,
              inputSchema: tool.source.inputSchema,
              defaults: tool.source.toolView?.defaults,
              extendSchema: tool.shouldExtend ? projection?.extend?.schema : undefined,
              flattenUnionInput: projection?.flattenUnionInput,
              inputRecursionDepth:
                tool.source.inputRecursionDepth ?? projection?.inputRecursionDepth,
              inputNestingDepth:
                tool.source.inputNestingDepth ?? projection?.inputNestingDepth,
              onInputNestingOpened: (path) => opened.add(path),
              unrepresentable: 'any',
            })
          : buildToolPresentationSchema({
              inputSchema: tool.source.input,
              flattenUnionInput: projection?.flattenUnionInput,
              inputRecursionDepth: projection?.inputRecursionDepth,
              inputNestingDepth: projection?.inputNestingDepth,
              onInputNestingOpened: (path) => opened.add(path),
              unrepresentable: 'any',
            });
      for (const entry of findUntypedProperties(schema)) {
        if (opened.has(entry.path)) continue;
        const fullPath = `${tool.name}.${entry.path}`;
        if (!allowedUntyped.has(fullPath)) untypedSet.add(fullPath);
      }
    }
  };

  for (const tool of agentTools) {
    const bytes = utf8Length(tool.presentationSchema);
    agentSchemaBytes += bytes;
    sizes.push({ name: tool.name, bytes });
  }
  collectUntyped('AGENT', options.services, runtimeTools, options.agentProjection);
  if (options.mcpSurfaces && Object.keys(options.mcpSurfaces).length > 0) {
    for (const surfaceName of Object.keys(options.mcpSurfaces).sort(compareCodeUnits)) {
      const surface = options.mcpSurfaces[surfaceName];
      if (!surface) continue;
      collectUntyped(
        'MCP',
        surface.services ?? options.services,
        surface.runtimeTools ?? runtimeTools,
        surface.projection ?? options.mcpProjection,
      );
    }
  } else {
    collectUntyped('MCP', options.services, runtimeTools, options.mcpProjection);
  }

  const envelopeViolations = new Set<string>();
  for (const op of collectSurfaceOperations(
    options.services,
    runtimeTools,
    options.mcpSurfaces,
  )) {
    const action = op.methodDef ? op.methodDef.key : (op.runtimeDef?.identity.action ?? '');
    const toolName = op.methodDef ? op.methodDef.toolName : op.runtimeDef?.name;
    const listOp = isList({
      key: op.key,
      action,
      ...(toolName !== undefined && { toolName }),
    });
    const output = op.methodDef ? op.methodDef.outputSchema : op.runtimeDef?.output;
    if (output) {
      for (const violation of inspectEnvelope(output, op.key, listOp)) {
        envelopeViolations.add(violation);
      }
    }
    const viewOutput = op.methodDef?.toolView?.output;
    if (viewOutput) {
      for (const violation of inspectEnvelope(viewOutput, `${op.key} (toolView)`, listOp)) {
        envelopeViolations.add(violation);
      }
    }
  }

  const topTools = sizes
    .sort((left, right) => right.bytes - left.bytes || compareCodeUnits(left.name, right.name))
    .slice(0, 5);

  return {
    baseline: {
      agentSchemaBytes,
      untypedProperties: [...untypedSet].sort(compareCodeUnits),
      envelopeViolations: [...envelopeViolations].sort(compareCodeUnits),
    },
    topTools,
  };
}

/**
 * Atomically write a normalized ratchet baseline JSON file with `0644`
 * permissions suitable for version control.
 */
export async function writeToolSurfaceBaseline(
  path: string,
  baseline: ToolSurfaceRatchetBaseline,
): Promise<void> {
  const parsed = ToolSurfaceRatchetBaselineSchema.parse(baseline);
  const normalized: ToolSurfaceRatchetBaseline = {
    agentSchemaBytes: parsed.agentSchemaBytes,
    untypedProperties: [...new Set(parsed.untypedProperties)].sort(compareCodeUnits),
    envelopeViolations: [...new Set(parsed.envelopeViolations)].sort(compareCodeUnits),
  };
  await writeFileAtomic(path, `${JSON.stringify(normalized, null, 2)}\n`, { mode: 0o644 });
}

function diffSortedLists(
  baseline: readonly string[],
  actual: readonly string[],
): { added: string[]; removed: string[] } {
  const baseSet = new Set(baseline);
  const actualSet = new Set(actual);
  const added = actual.filter((item) => !baseSet.has(item)).sort(compareCodeUnits);
  const removed = baseline.filter((item) => !actualSet.has(item)).sort(compareCodeUnits);
  return { added, removed };
}

/** Check 7: bidirectional strict equality between computed ratchet metrics and baseline. */
export async function runSchemaRatchetCheck(options: {
  readonly services: readonly ServiceDef[];
  readonly runtimeTools: readonly SurfaceRuntimeToolDefinition[];
  readonly agentProjection?: ToolSurfaceProjectionOptions;
  readonly mcpProjection?: ToolSurfaceProjectionOptions;
  readonly mcpSurfaces?: Readonly<Record<string, ToolSurfaceMcpSurface>>;
  readonly config: ToolSurfaceRatchetConfig;
}): Promise<{
  readonly findings: ToolSurfaceFinding[];
  readonly snapshot: ToolSurfaceRatchetSnapshot;
}> {
  const snapshot = computeToolSurfaceRatchet({
    services: options.services,
    runtimeTools: options.runtimeTools,
    agentProjection: options.agentProjection,
    mcpProjection: options.mcpProjection,
    mcpSurfaces: options.mcpSurfaces,
    allowUntyped: options.config.allowUntyped,
    isListOperation: options.config.isListOperation,
  });
  const hint = options.config.updateCommand
    ? `Update baseline with: ${options.config.updateCommand}`
    : DEFAULT_UPDATE_HINT;

  let rawBaseline: unknown = options.config.baseline;
  let baselineSubject = 'schemaRatchet.baseline';
  if ('path' in options.config.baseline) {
    baselineSubject = options.config.baseline.path;
    try {
      rawBaseline = JSON.parse(await readFile(options.config.baseline.path, 'utf8'));
    } catch (error) {
      return {
        snapshot,
        findings: [
          {
            check: 'schemaRatchet',
            subject: baselineSubject,
            message: `Cannot read schema ratchet baseline "${baselineSubject}": ${error instanceof Error ? error.message : String(error)}`,
            hint,
          },
        ],
      };
    }
  }

  const parsed = ToolSurfaceRatchetBaselineSchema.safeParse(rawBaseline);
  if (!parsed.success) {
    return {
      snapshot,
      findings: [
        {
          check: 'schemaRatchet',
          subject: baselineSubject,
          message: `Invalid schema ratchet baseline: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`,
          hint,
        },
      ],
    };
  }

  const findings: ToolSurfaceFinding[] = [];
  const expected = parsed.data;
  const actual = snapshot.baseline;

  if (actual.agentSchemaBytes !== expected.agentSchemaBytes) {
    const direction = actual.agentSchemaBytes > expected.agentSchemaBytes ? 'grew' : 'shrank';
    const top = snapshot.topTools.map((tool) => `${tool.name} (${tool.bytes} B)`).join(', ');
    findings.push({
      check: 'schemaRatchet',
      subject: 'agentSchemaBytes',
      message: `agentSchemaBytes ${direction} from ${expected.agentSchemaBytes} to ${actual.agentSchemaBytes} (top tools: ${top || 'none'})`,
      hint,
    });
  }

  const untypedDiff = diffSortedLists(expected.untypedProperties, actual.untypedProperties);
  if (untypedDiff.added.length > 0 || untypedDiff.removed.length > 0) {
    const parts: string[] = [];
    if (untypedDiff.added.length > 0) parts.push(`added: ${untypedDiff.added.join(', ')}`);
    if (untypedDiff.removed.length > 0)
      parts.push(`removed: ${untypedDiff.removed.join(', ')}`);
    findings.push({
      check: 'schemaRatchet',
      subject: 'untypedProperties',
      message: `untypedProperties drifted from baseline (${parts.join('; ')})`,
      hint,
    });
  }

  const envelopeDiff = diffSortedLists(expected.envelopeViolations, actual.envelopeViolations);
  if (envelopeDiff.added.length > 0 || envelopeDiff.removed.length > 0) {
    const parts: string[] = [];
    if (envelopeDiff.added.length > 0) parts.push(`added: ${envelopeDiff.added.join(', ')}`);
    if (envelopeDiff.removed.length > 0)
      parts.push(`removed: ${envelopeDiff.removed.join(', ')}`);
    findings.push({
      check: 'schemaRatchet',
      subject: 'envelopeViolations',
      message: `envelopeViolations drifted from baseline (${parts.join('; ')})`,
      hint,
    });
  }

  return { findings, snapshot };
}
