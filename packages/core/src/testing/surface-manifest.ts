import { z } from 'zod';
import { TOOL_TRANSPORTS, type ToolTransport } from '../contract/define';
import { compareCodeUnits, serializeCanonicalJson } from '../internal/canonical-json';
import { joinRoutePath } from '../internal/route-pattern';
import type { RealtimeContract, RealtimeEventRegistry } from '../realtime/contract';
import type { RouteGroup, ServiceDef } from '../server/types';
import type { CliCommandDefinition } from '../tools/cli/command';
import {
  type McpSchemaValidationConfig,
  mcpProjectionCandidate,
  prepareProjectedMcpTools,
} from '../tools/internal/mcp-projection';
import {
  projectToolSurface,
  projectToolSurfaceEntries,
  type SurfaceRuntimeToolDefinition,
  type SurfaceToolExtension,
} from '../tools/internal/surface-projector';
import {
  digestValue,
  type OperationSource,
  operationFingerprint,
  operationFrom,
  operationKey,
  presentationDigest,
  runtimeOperationSource,
  schemaDigest,
  sortTools,
} from './surface-manifest-digest';

/**
 * The snapshot format's own version — bumped whenever an operation gains a field every snapshot
 * carries. An optional one absent where undeclared (`toolView`, `refusals`) leaves old snapshots
 * byte-identical and keeps the version.
 */
export const SURFACE_MANIFEST_VERSION = 3;

const HttpMethodSchema = z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']);
const ToolTransportSchema = z.enum(TOOL_TRANSPORTS);
const SurfaceTransportSchema = z.enum(['HTTP', 'MCP', 'AGENT', 'CLI', 'REALTIME']);

export const SurfaceSchemaDigestsSchema = z.object({
  params: z.string().nullable(),
  input: z.string().nullable(),
  output: z.string().nullable(),
  multipart: z.string().nullable(),
});

/**
 * The questions an operation asks before it runs, as the host sees them.
 *
 * `null` means the operation declares no MCP policy at all. A list means those
 * exact rounds; `'resolved-per-call'` means a resolver decides them and only
 * the fact that it does is fixed at declaration time. Gaining, losing or
 * changing any of this changes the contract a host is coded against, so it
 * belongs in the snapshot that review reads.
 */
export const SurfaceManifestOperationMcpSchema = z
  .object({
    inputRequired: z.union([
      z.array(
        z.object({ key: z.string(), message: z.string(), schema: z.string().nullable() }),
      ),
      z.literal('resolved-per-call'),
    ]),
  })
  .nullable();

/**
 * What an operation answers on the tool surface when that is not its HTTP
 * answer. Present only where a view is declared — absence means the tools answer
 * exactly as HTTP does — so a snapshot of an application without views does not
 * move a byte. `project` records THAT a projection runs; its code has no digest,
 * and the schema it is held to does. → ADR 0196.
 */
export const SurfaceManifestOperationToolViewSchema = z.object({
  defaults: z.string().nullable(),
  output: z.string().nullable(),
  project: z.boolean(),
});

/**
 * One code an operation declared it refuses with (`refuses`, ADR 0330). Present only on an
 * operation that declares refusals, so a snapshot of an application without them does not move.
 */
export const SurfaceManifestOperationRefusalSchema = z.object({
  code: z.string(),
  status: z.number().int(),
  details: z.string().nullable(),
});

export const SurfaceManifestOperationSchema = z.object({
  kind: z.enum(['contract', 'runtime']),
  service: z.string(),
  action: z.string(),
  method: HttpMethodSchema,
  scope: z.string().nullable(),
  description: z.string(),
  schemas: SurfaceSchemaDigestsSchema,
  mcp: SurfaceManifestOperationMcpSchema,
  toolView: SurfaceManifestOperationToolViewSchema.optional(),
  refusals: z.array(SurfaceManifestOperationRefusalSchema).optional(),
  /** `refusals` is not the whole list (`EndpointDef.refusesOthers`). */
  refusesOthers: z.literal(true).optional(),
  http: z.array(z.object({ method: HttpMethodSchema, path: z.string() })),
});

export const SurfaceManifestToolSchema = z.object({
  kind: z.enum(['contract', 'runtime']),
  service: z.string(),
  action: z.string(),
  name: z.string(),
  input: z.string(),
});

export const SurfaceManifestToolSurfaceSchema = z.object({
  transport: ToolTransportSchema,
  surface: z.string().nullable(),
  tools: z.array(SurfaceManifestToolSchema),
});

export const SurfaceManifestCliCommandSchema = z.object({
  name: z.string(),
  description: z.string(),
  input: z.string(),
  output: z.string().nullable(),
});

export const SurfaceManifestExtensionSchema = z.object({
  name: z.string(),
  transport: SurfaceTransportSchema,
});

export const SurfaceRealtimeSchemaPairSchema = z.object({
  input: z.string(),
  output: z.string(),
});

export const SurfaceManifestRealtimeEventSchema = z.object({
  contract: z.string(),
  direction: z.enum(['serverToClient', 'clientToServer']),
  event: z.string(),
  args: SurfaceRealtimeSchemaPairSchema,
  acknowledgement: SurfaceRealtimeSchemaPairSchema.nullable(),
});

export const SurfaceManifestSchema = z.object({
  manifestVersion: z.literal(SURFACE_MANIFEST_VERSION),
  digestVersion: z.literal(1),
  operations: z.array(SurfaceManifestOperationSchema),
  toolSurfaces: z.array(SurfaceManifestToolSurfaceSchema),
  realtimeContracts: z.array(z.string()),
  realtime: z.array(SurfaceManifestRealtimeEventSchema),
  cliOnly: z.array(SurfaceManifestCliCommandSchema),
  extensions: z.array(SurfaceManifestExtensionSchema),
});

export type SurfaceManifest = z.infer<typeof SurfaceManifestSchema>;
export type SurfaceManifestOperation = z.infer<typeof SurfaceManifestOperationSchema>;
export type SurfaceManifestOperationRefusal = z.infer<
  typeof SurfaceManifestOperationRefusalSchema
>;
export type SurfaceManifestOperationToolView = z.infer<
  typeof SurfaceManifestOperationToolViewSchema
>;
export type SurfaceManifestOperationMcp = z.infer<
  typeof SurfaceManifestOperationMcpSchema
>;
export type SurfaceManifestTool = z.infer<typeof SurfaceManifestToolSchema>;
export type SurfaceManifestToolSurface = z.infer<typeof SurfaceManifestToolSurfaceSchema>;
export type SurfaceManifestRealtimeEvent = z.infer<
  typeof SurfaceManifestRealtimeEventSchema
>;
export type SurfaceManifestExtension = z.infer<typeof SurfaceManifestExtensionSchema>;

/** Peer-free runtime-operation descriptor consumed only by manifest projection. */
export type {
  SurfaceRuntimeToolDefinition,
  SurfaceToolExtension,
} from '../tools/internal/surface-projector';

/** Plain service/runtime selection shared by every tool transport. */
export interface SurfaceToolDefinition {
  services?: readonly ServiceDef[];
  runtimeTools?: readonly SurfaceRuntimeToolDefinition[];
}

/** Agent is the only non-MCP projection with presentation-shaping options. */
export interface SurfaceAgentProjection extends SurfaceToolDefinition {
  extend?: SurfaceToolExtension;
  flattenUnionInput?: boolean;
  inputRecursionDepth?: number;
  /** The most levels the provider accepts in one input document; deeper nodes open. Absent: no limit. */
  inputNestingDepth?: number;
}

/** Global MCP preparation policy shared by direct and finite named surfaces. */
export interface SurfaceMcpPreparation {
  extend?: SurfaceToolExtension;
  flattenUnionInput?: boolean;
  inputRecursionDepth?: number;
  /** The most levels the provider accepts in one input document; deeper nodes open. Absent: no limit. */
  inputNestingDepth?: number;
  schemaValidation?: McpSchemaValidationConfig;
  multiRound?: { stateConfigured: boolean; maxRounds: number };
}

export interface SurfaceManifestConfig {
  /** Shared shorthand: HTTP services plus every tool transport unless overridden below. */
  services?: readonly ServiceDef[];
  groups?: readonly Pick<RouteGroup, 'pathPrefix' | 'services'>[];
  scopePrefixes?: Readonly<Record<string, string>>;
  runtimeTools?: readonly SurfaceRuntimeToolDefinition[];
  /** Explicit static projections replace the shared shorthand for that transport. */
  toolSurfaces?: {
    MCP?: SurfaceToolDefinition;
    AGENT?: SurfaceAgentProjection;
    CLI?: SurfaceToolDefinition;
  };
  /** Finite MCP alternatives selected by the application at runtime. */
  mcpSurfaces?: Readonly<Record<string, SurfaceToolDefinition>>;
  /** One preparation policy, matching the real MCP server's global configuration. */
  mcpPreparation?: SurfaceMcpPreparation;
  /** Realtime contracts are named by the manifest, not by the runtime contract API. */
  realtime?: Readonly<
    Record<string, RealtimeContract<RealtimeEventRegistry, RealtimeEventRegistry>>
  >;
  cliCommands?: readonly CliCommandDefinition[];
  extensions?: readonly SurfaceManifestExtension[];
}

/** Every realtime event of every contract, in contract, direction and event order. */
function realtimeEvents(
  config: SurfaceManifestConfig,
  realtimeContracts: readonly string[],
): SurfaceManifestRealtimeEvent[] {
  const realtime: SurfaceManifestRealtimeEvent[] = [];
  for (const contractName of realtimeContracts) {
    const contract = config.realtime?.[contractName];
    if (!contract) continue;
    for (const direction of ['serverToClient', 'clientToServer'] satisfies Array<
      'serverToClient' | 'clientToServer'
    >) {
      const registry = contract[direction];
      for (const event of Object.keys(registry).sort(compareCodeUnits)) {
        const definition = registry[event];
        if (!definition) continue;
        const argsInput = schemaDigest(definition.args, 'input');
        const argsOutput = schemaDigest(definition.args, 'output');
        if (!argsInput || !argsOutput)
          throw new Error('Realtime args schema digest missing');
        let acknowledgement: { input: string; output: string } | null = null;
        if (definition.ack) {
          const input = schemaDigest(definition.ack, 'input');
          const output = schemaDigest(definition.ack, 'output');
          if (!input || !output) throw new Error('Realtime ack schema digest missing');
          acknowledgement = { input, output };
        }
        realtime.push({
          contract: contractName,
          direction,
          event,
          args: { input: argsInput, output: argsOutput },
          acknowledgement,
        });
      }
    }
  }
  return realtime;
}

/** Build one versioned snapshot of the declared transport-specific surface. */
export function buildSurfaceManifest(config: SurfaceManifestConfig): SurfaceManifest {
  const operations = new Map<string, SurfaceManifestOperation>();
  const operationFingerprints = new Map<string, string>();
  const operationDefinitions = new Map<string, object>();

  const addOperation = (
    kind: 'contract' | 'runtime',
    source: OperationSource,
  ): SurfaceManifestOperation => {
    const candidate = operationFrom(kind, source);
    const key = operationKey(kind, candidate.service, candidate.action);
    const definition = source.definitionToken ?? source;
    const existing = operations.get(key);
    if (!existing) {
      operations.set(key, candidate);
      operationFingerprints.set(key, operationFingerprint(source));
      operationDefinitions.set(key, definition);
      return candidate;
    }
    if (
      operationDefinitions.get(key) !== definition ||
      operationFingerprints.get(key) !== operationFingerprint(source)
    ) {
      throw new Error(
        `Conflicting ${kind} operation identity ${candidate.service}.${candidate.action}`,
      );
    }
    return existing;
  };

  const addHttp = (service: ServiceDef, prefix: string): void => {
    for (const method of Object.values(service.methods)) {
      const operation = addOperation('contract', method);
      if (method.expose && !method.expose.includes('HTTP')) continue;
      const route = {
        method: method.method,
        path: joinRoutePath(prefix, service.prefix, method.path),
      };
      if (
        !operation.http.some(
          (entry) => entry.method === route.method && entry.path === route.path,
        )
      ) {
        operation.http.push(route);
      }
    }
  };

  for (const service of config.services ?? []) {
    addHttp(service, config.scopePrefixes?.[service.scope] ?? '');
  }
  for (const group of config.groups ?? []) {
    for (const service of group.services) addHttp(service, group.pathPrefix ?? '');
  }

  const toolSurfaces: SurfaceManifestToolSurface[] = [];
  const addToolProjection = (
    transport: ToolTransport,
    surface: string | null,
    projection: SurfaceToolDefinition,
    presentation: Pick<
      SurfaceAgentProjection,
      'extend' | 'flattenUnionInput' | 'inputRecursionDepth' | 'inputNestingDepth'
    > = {},
  ): void => {
    const collected =
      transport === 'MCP'
        ? prepareProjectedMcpTools(
            projectToolSurfaceEntries(projection, 'MCP', config.mcpPreparation ?? {}).map(
              mcpProjectionCandidate,
            ),
            config.mcpPreparation ?? {},
          ).map((prepared) => ({
            ...prepared.tool,
            presentationSchema: prepared.inputSchema,
          }))
        : projectToolSurface(projection, transport, presentation);

    const tools: SurfaceManifestTool[] = [];
    for (const entry of collected) {
      const source: OperationSource =
        entry.kind === 'contract' ? entry.source : runtimeOperationSource(entry.source);
      const operation = addOperation(entry.kind, source);
      tools.push({
        kind: entry.kind,
        service: operation.service,
        action: operation.action,
        name: entry.name,
        input: presentationDigest(entry.presentationSchema),
      });
    }
    toolSurfaces.push({ transport, surface, tools: sortTools(tools) });
  };

  const shared: SurfaceToolDefinition = {
    services: config.services,
    runtimeTools: config.runtimeTools,
  };
  const explicitMcp = config.toolSurfaces?.MCP;
  const namedMcp = config.mcpSurfaces;
  if (explicitMcp && namedMcp) {
    throw new Error(
      'Surface manifest MCP topology must use either one direct surface or named surfaces',
    );
  }
  if (explicitMcp) addToolProjection('MCP', null, explicitMcp);
  if (namedMcp) {
    for (const name of Object.keys(namedMcp).sort(compareCodeUnits)) {
      const projection = namedMcp[name];
      if (projection) addToolProjection('MCP', name, projection);
    }
  }
  if (!explicitMcp && !namedMcp) addToolProjection('MCP', null, shared);
  const agent = config.toolSurfaces?.AGENT;
  addToolProjection('AGENT', null, agent ?? shared, agent ?? {});
  addToolProjection('CLI', null, config.toolSurfaces?.CLI ?? shared);

  const realtimeContracts = Object.keys(config.realtime ?? {}).sort(compareCodeUnits);
  const realtime = realtimeEvents(config, realtimeContracts);

  const cliOnly = (config.cliCommands ?? [])
    .map((command) => ({
      name: command.name,
      description: command.description,
      input: schemaDigest(command.input, 'input') ?? digestValue({}),
      output: schemaDigest(command.output, 'output'),
    }))
    .sort((left, right) => compareCodeUnits(left.name, right.name));

  for (const operation of operations.values()) {
    operation.http.sort(
      (left, right) =>
        compareCodeUnits(left.path, right.path) ||
        compareCodeUnits(left.method, right.method),
    );
  }

  return SurfaceManifestSchema.parse({
    manifestVersion: SURFACE_MANIFEST_VERSION,
    digestVersion: 1,
    operations: [...operations.values()].sort(
      (left, right) =>
        compareCodeUnits(left.service, right.service) ||
        compareCodeUnits(left.action, right.action) ||
        compareCodeUnits(left.kind, right.kind),
    ),
    toolSurfaces: toolSurfaces.sort(
      (left, right) =>
        compareCodeUnits(left.transport, right.transport) ||
        compareCodeUnits(left.surface ?? '', right.surface ?? ''),
    ),
    realtimeContracts,
    realtime,
    cliOnly,
    extensions: [...(config.extensions ?? [])].sort(
      (left, right) =>
        compareCodeUnits(left.transport, right.transport) ||
        compareCodeUnits(left.name, right.name),
    ),
  });
}

export function assertSurfaceManifestSnapshot(
  manifest: SurfaceManifest,
  snapshot: SurfaceManifest,
): void {
  // A snapshot from an older format fails the schema on a literal, and the
  // resulting "expected 3, received 2" says nothing about what to do. The
  // remedy is always the same and belongs in the message.
  const committed: unknown = Reflect.get(snapshot, 'manifestVersion');
  if (committed !== SURFACE_MANIFEST_VERSION) {
    throw new Error(
      `Surface snapshot is manifestVersion ${String(committed)}; this build writes ` +
        `${SURFACE_MANIFEST_VERSION}. Regenerate it and review the diff — the format ` +
        'changed, so the first regeneration is expected to be large.',
    );
  }
  const actual = serializeCanonicalJson(SurfaceManifestSchema.parse(manifest));
  const expected = serializeCanonicalJson(SurfaceManifestSchema.parse(snapshot));
  if (actual !== expected) {
    throw new Error(
      `Surface manifest diverged from its committed snapshot\nexpected: ${expected}\nactual: ${actual}`,
    );
  }
}
