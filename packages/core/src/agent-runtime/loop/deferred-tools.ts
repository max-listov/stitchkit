import { resolveToolAccess } from '../../tools/access';
import { mountAgentTools } from '../../tools/agent-tools';
import { buildToolManifest } from '../../tools/manifest';
import { executableAgentRuntimeTools } from '../../tools/runtime-tool';
import { AgentContextOverflowError } from '../context-refusal';
import type {
  DeferredAgentToolController,
  DeferredAgentToolSurfaceConfig,
  DeferredAgentToolSurfaceDefinition,
  DeferredResolvedSurface,
} from '../deferred-tool-types';
import type {
  AgentToolCallRepairFunction,
  AgentToolCallRepairInput,
} from '../providers/models-driver-step';
import {
  createDeferredSearchTool,
  placeholderDeferredSearch,
} from './deferred-tool-search';
import {
  cumulativeSelection,
  hasValidSelectionReceipt,
  positive,
  referencedTools,
  schemaBytes,
  uniqueKnown,
  utf8Bytes,
} from './deferred-tool-selection';
import type { AgentRuntimePrepareStep, AgentRuntimeRunContext } from './runtime';

export * from '../deferred-tool-types';

/** The search call a known inactive call becomes: its exact name, marked by the runtime. */
function repairedSearchCall(
  toolCall: AgentToolCallRepairInput['toolCall'],
  searchName: string,
): AgentToolCallRepairInput['toolCall'] {
  return {
    ...toolCall,
    toolName: searchName,
    input: JSON.stringify({ query: toolCall.toolName, reason: 'inactive_call' }),
  };
}

function configuredSurfaces<CONTEXT>(
  config: DeferredAgentToolSurfaceConfig<CONTEXT>,
): Readonly<Record<string, DeferredAgentToolSurfaceDefinition>> {
  return 'surfaces' in config ? config.surfaces : { default: config };
}

function resolveSurface<CONTEXT>(
  config: DeferredAgentToolSurfaceConfig<CONTEXT>,
  surfaces: ReadonlyMap<string, DeferredResolvedSurface>,
  runContext: AgentRuntimeRunContext<CONTEXT>,
): DeferredResolvedSurface {
  const key = 'surfaces' in config ? config.selectSurface(runContext) : 'default';
  const surface = surfaces.get(key);
  if (!surface) throw new Error(`Unknown deferred Agent tool surface "${key}"`);
  return surface;
}

/** How the surface advertises every input: the one projection its manifest and its mount use. */
type SurfaceProjection = Pick<
  DeferredAgentToolSurfaceConfig<unknown>,
  'extend' | 'flattenUnionInput' | 'inputRecursionDepth' | 'inputNestingDepth'
>;

const PROJECTION_KEYS = [
  'extend',
  'flattenUnionInput',
  'inputRecursionDepth',
  'inputNestingDepth',
] as const;

const SURFACE_TOOL_KEYS = ['runtimeTools', 'registry'] as const;

function surfaceProjection<CONTEXT>(
  config: DeferredAgentToolSurfaceConfig<CONTEXT>,
): SurfaceProjection {
  return {
    ...(config.extend !== undefined && { extend: config.extend }),
    ...(config.flattenUnionInput !== undefined && {
      flattenUnionInput: config.flattenUnionInput,
    }),
    ...(config.inputRecursionDepth !== undefined && {
      inputRecursionDepth: config.inputRecursionDepth,
    }),
    ...(config.inputNestingDepth !== undefined && {
      inputNestingDepth: config.inputNestingDepth,
    }),
  };
}

/**
 * A mount that names a projection option or tool-catalog option would contradict the surface
 * whose manifest and byte ceilings were already measured.
 */
function refuseMountSurfaceOptions(mountConfig: object): void {
  for (const key of PROJECTION_KEYS) {
    if (key in mountConfig)
      throw new TypeError(
        `createDeferredAgentToolSurface.mount: ${key} belongs to createDeferredAgentToolSurface, where maxSchemaBytes measures the schemas it shapes`,
      );
  }
  for (const key of SURFACE_TOOL_KEYS) {
    if (key in mountConfig)
      throw new TypeError(
        `createDeferredAgentToolSurface.mount: ${key} belongs to createDeferredAgentToolSurface, which owns the mounted runtime tools`,
      );
  }
}

function resolveAllSurfaces<CONTEXT>(
  config: DeferredAgentToolSurfaceConfig<CONTEXT>,
  projection: SurfaceProjection,
): Map<string, DeferredResolvedSurface> {
  const placeholderSearch = placeholderDeferredSearch(config.search.name);
  const surfaces = new Map<string, DeferredResolvedSurface>();
  for (const [key, definition] of Object.entries(configuredSurfaces(config))) {
    const runtimeTools = executableAgentRuntimeTools(definition.runtimeTools ?? []);
    const fullManifest = buildToolManifest({
      ...(definition.services && { services: definition.services }),
      runtimeTools: [...runtimeTools, placeholderSearch],
      ...projection,
      transport: 'AGENT',
    });
    const searchEntry = fullManifest.find((entry) => entry.name === config.search.name);
    if (!searchEntry)
      throw new Error(`Search tool "${config.search.name}" is not Agent-exposed`);
    const manifest = fullManifest.filter((entry) => entry.name !== config.search.name);
    const byName = new Map(manifest.map((entry) => [entry.name, entry]));
    const provisional: DeferredResolvedSurface = {
      key,
      definition,
      manifest,
      byName,
      searchEntry,
      alwaysOn: [],
    };
    const alwaysOn = uniqueKnown(definition.alwaysOn ?? [], provisional);
    if (alwaysOn.rejected > 0)
      throw new Error(`Surface "${key}" has an unknown or duplicate alwaysOn tool`);
    surfaces.set(key, { ...provisional, alwaysOn: alwaysOn.names });
  }
  if (surfaces.size === 0)
    throw new Error('Deferred Agent tool surface registry must not be empty');
  return surfaces;
}

function assertConstructionBudgets<CONTEXT>(
  config: DeferredAgentToolSurfaceConfig<CONTEXT>,
  surfaces: ReadonlyMap<string, DeferredResolvedSurface>,
): void {
  for (const surface of surfaces.values()) {
    const base = [...surface.alwaysOn, config.search.name];
    if (base.length > config.activation.maxActiveTools) {
      throw new Error(`Surface "${surface.key}" base tools exceed maxActiveTools`);
    }
    if (schemaBytes(base, surface) > config.activation.maxSchemaBytes) {
      throw new Error(`Surface "${surface.key}" base tools exceed maxSchemaBytes`);
    }
  }
  const minimumReceipt = {
    schemaVersion: 1,
    kind: 'stitchkit.deferred-tool-selection',
    status: 'NO_MATCH',
    runId: 'run',
    surfaceKey: 'surface',
    selected: [],
    matches: [],
    truncated: false,
  };
  if (config.search.maxResultBytes < utf8Bytes(minimumReceipt)) {
    throw new Error('search.maxResultBytes cannot contain the minimum search receipt');
  }
}

function assertActiveBudget<CONTEXT>(
  config: DeferredAgentToolSurfaceConfig<CONTEXT>,
  names: readonly string[],
  surface: DeferredResolvedSurface,
): number {
  if (names.length > config.activation.maxActiveTools) {
    throw new AgentContextOverflowError('Deferred Agent active-tool ceiling exceeded');
  }
  const bytes = schemaBytes(names, surface);
  if (bytes > config.activation.maxSchemaBytes) {
    throw new AgentContextOverflowError('Deferred Agent schema-byte ceiling exceeded');
  }
  return bytes;
}

export function createDeferredAgentToolSurface<CONTEXT>(
  config: DeferredAgentToolSurfaceConfig<CONTEXT>,
): DeferredAgentToolController<CONTEXT> {
  positive('search.maxQueryBytes', config.search.maxQueryBytes);
  positive('search.maxResults', config.search.maxResults);
  positive('search.maxResultBytes', config.search.maxResultBytes);
  positive('activation.maxSelectedTools', config.activation.maxSelectedTools);
  positive('activation.maxActiveTools', config.activation.maxActiveTools);
  positive('activation.maxSchemaBytes', config.activation.maxSchemaBytes);
  const projection = surfaceProjection(config);
  const surfaces = resolveAllSurfaces(config, projection);
  assertConstructionBudgets(config, surfaces);

  const catalog = new Set(
    [...surfaces.values()].flatMap((surface) => [...surface.byName.keys()]),
  );
  /**
   * A call to a catalog tool that is mounted but not active becomes a search round. The tool set
   * it reads is the one the loop holds — the mount, however the application spread or merged it —
   * so the repair needs nothing attached to the tools.
   */
  const baseRepair: AgentToolCallRepairFunction = ({
    toolCall,
    activeTools,
    tools,
    error,
  }) => {
    const name = toolCall.toolName;
    if (
      error.kind !== 'unknown-tool' ||
      !catalog.has(name) ||
      !Object.hasOwn(tools, name) ||
      !Object.hasOwn(tools, config.search.name) ||
      activeTools.includes(name)
    ) {
      return null;
    }
    return repairedSearchCall(toolCall, config.search.name);
  };

  return {
    mount(runContext, mountConfig) {
      resolveToolAccess('createDeferredAgentToolSurface.mount', mountConfig);
      refuseMountSurfaceOptions(mountConfig);
      const surface = resolveSurface(config, surfaces, runContext);
      const runtimeTools = [
        ...executableAgentRuntimeTools(surface.definition.runtimeTools ?? []),
        createDeferredSearchTool(config, runContext, surface),
      ];
      return mountAgentTools([...(surface.definition.services ?? [])], {
        ...mountConfig,
        ...projection,
        runtimeTools,
      });
    },
    prepareStep(applicationPrepareStep) {
      const prepared: AgentRuntimePrepareStep<CONTEXT> = async (input) => {
        const application = await applicationPrepareStep?.(input);
        const surface = resolveSurface(config, surfaces, input);
        const pins = uniqueKnown(config.pins?.(input) ?? [], surface);
        if (pins.rejected > 0) {
          throw new AgentContextOverflowError(
            'Deferred Agent pins contain unknown or duplicate tools',
          );
        }
        const baseKnown = uniqueKnown(
          [...surface.alwaysOn, ...pins.names],
          surface,
        ).names;
        const baseNames = [config.search.name, ...baseKnown];
        const baseBytes = assertActiveBudget(config, baseNames, surface);
        const selection = cumulativeSelection(
          input.messages,
          config.search.name,
          input.run.id,
          surface,
          baseNames,
          baseBytes,
          config.activation,
        );
        if (selection.overflowedLatest) {
          throw new AgentContextOverflowError(
            'Deferred Agent selected tool exceeds active-tool or schema-byte ceiling alongside current base tools',
          );
        }
        const hasCurrentReceipt = hasValidSelectionReceipt(
          input.responseMessages,
          config.search.name,
          input.run.id,
          surface,
        );
        const names = [...baseNames, ...selection.selected];
        const surfaceBytes = assertActiveBudget(config, names, surface);
        const allowed =
          application?.activeTools !== undefined
            ? new Set<string>(application.activeTools)
            : undefined;
        const activeTools = allowed ? names.filter((name) => allowed.has(name)) : names;
        const referenced = referencedTools(
          input.messages,
          config.search.name,
          surface,
          baseNames,
        );
        const deferredTools = allowed
          ? referenced.filter((name) => allowed.has(name))
          : referenced;
        const bytes =
          activeTools.length === names.length
            ? surfaceBytes
            : schemaBytes(activeTools, surface);
        config.observe?.({
          schemaVersion: 1,
          type: 'step',
          runId: input.run.id,
          surfaceKey: surface.key,
          catalogTools: surface.manifest.length,
          baseTools: surface.alwaysOn.length + 1,
          pinnedTools: pins.names.length,
          selectedTools: selection.selected.length,
          activeTools: activeTools.length,
          activeSchemaBytes: bytes,
          rejectedNames: 0,
          evictedTools: selection.evictedTools,
          source: hasCurrentReceipt ? 'current' : selection.source,
        });
        return {
          ...application,
          activeTools,
          ...(deferredTools.length > 0 && { deferredTools }),
        };
      };
      return prepared;
    },
    repairToolCall(applicationRepairToolCall) {
      if (!applicationRepairToolCall) return baseRepair;
      return async (input) =>
        (await applicationRepairToolCall(input)) ?? baseRepair(input);
    },
  };
}
