/** What the tools of a program say of themselves for a person, without connecting to its server. */
import { MCP_SHOWN_META_KEY, type ToolDescriptions } from '../contract/tool-shown';
import { isRecord } from '../internal/typed';
import type { ServiceDef } from '../server/types';
import {
  projectToolSurfaceEntries,
  type SurfaceRuntimeToolDefinition,
} from './internal/surface-projector';
import { declaredRead, readDiscoveredToolAnnotations } from './read-operation';

type ToolDescription = ToolDescriptions['tools'][number];

function descriptionOf(
  operation: string,
  reads: boolean | undefined,
  shown: unknown,
): ToolDescription {
  return {
    operation,
    ...(reads !== undefined && { reads }),
    ...(shown !== undefined && { shown }),
  };
}

/** The description beside a listed tool, as its server wrote it. */
export function listedShown(meta: unknown): unknown {
  return isRecord(meta) ? meta[MCP_SHOWN_META_KEY] : undefined;
}

/** Of a `tools/list` result; anything else lists nothing. */
function ofListing(listed: unknown): ToolDescription[] {
  if (!isRecord(listed) || !Array.isArray(listed.tools)) return [];
  return listed.tools.flatMap((tool: unknown) => {
    if (!isRecord(tool) || typeof tool.name !== 'string') return [];
    const annotations = readDiscoveredToolAnnotations(tool.annotations);
    const reads = declaredRead({
      method: 'POST',
      ...(annotations && { annotations }),
    });
    return [descriptionOf(tool.name, reads, listedShown(tool._meta))];
  });
}

interface ToolDescriptionSources {
  /** The operations this program serves over MCP itself. */
  readonly services?: readonly ServiceDef[];
  readonly runtimeTools?: readonly SurfaceRuntimeToolDefinition[];
  /** `tools/list` results the program keeps, one for each server or profile. */
  readonly listed?: readonly unknown[];
}

/** One entry for each tool; of two with one name the first. */
export function toolDescriptions({
  services = [],
  runtimeTools = [],
  listed = [],
}: ToolDescriptionSources): ToolDescriptions {
  const own = projectToolSurfaceEntries({ services, runtimeTools }, 'MCP').map(
    ({ name, kind, source }) =>
      descriptionOf(
        name,
        declaredRead(
          kind === 'contract'
            ? source
            : { ...source.identity, annotations: source.annotations },
        ),
        source.shown,
      ),
  );
  const tools = new Map<string, ToolDescription>();
  for (const tool of [...own, ...listed.flatMap(ofListing)])
    if (!tools.has(tool.operation)) tools.set(tool.operation, tool);
  return { tools: [...tools.values()] };
}
