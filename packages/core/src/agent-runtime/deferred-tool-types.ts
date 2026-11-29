import { z } from 'zod';
import type { ServiceDef } from '../server/types';
import type { ToolAccess } from '../tools/access';
import type { AgentToolSet } from '../tools/agent-tools';
import type { ErrorHintFn, ToolCallHooks } from '../tools/execute-hooks';
import type { ToolExtend } from '../tools/mount';
import type { DeferredAgentRuntimeToolDefinition } from '../tools/runtime-tool-declaration';
import type { AgentRuntimePrepareStep, AgentRuntimeRunContext } from './loop/runtime';
import type { AgentToolCallRepairFunction } from './providers/models-driver-step';

export const DeferredAgentToolSearchInputSchema = z.object({
  query: z
    .string()
    .min(1)
    .describe(
      'An exact tool name, or words describing the tool. Matched as one phrase first, then word by word.',
    ),
  reason: z
    .enum(['inactive_call'])
    .optional()
    .describe('Written by the runtime. Leave it out.'),
});
export const DeferredAgentToolMatchSchema = z.object({
  name: z.string(),
  description: z.string(),
});
export const DeferredAgentToolReceiptSchema = z
  .object({
    schemaVersion: z.literal(1),
    kind: z.literal('stitchkit.deferred-tool-selection'),
    status: z.enum(['SELECTED', 'SEARCH_REQUIRED', 'NO_MATCH', 'SELECTION_REFUSED']),
    runId: z.string(),
    surfaceKey: z.string(),
    selected: z.array(z.string()),
    matches: z.array(DeferredAgentToolMatchSchema),
    truncated: z.boolean(),
  })
  .superRefine((receipt, context) => {
    const selected = receipt.status === 'SELECTED' || receipt.status === 'SEARCH_REQUIRED';
    if (selected !== receipt.selected.length > 0) {
      context.addIssue({
        code: 'custom',
        path: ['selected'],
        message: `${receipt.status} receipt has inconsistent selected tools`,
      });
    }
  });

export type DeferredAgentToolReceipt = z.infer<typeof DeferredAgentToolReceiptSchema>;
export interface DeferredAgentToolManifestEntry {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}
export interface DeferredAgentToolMountConfig {
  context?: Record<string, unknown>;
  hooks?: ToolCallHooks;
  /**
   * Required access policy for every mounted tool call — pass `{ gate }` with
   * `beforeHandle` or explicitly mark the surface `{ open }`.
   */
  access: ToolAccess;
  coerceJsonArgs?: boolean;
  onOutputStrip?: (toolName: string, paths: string[]) => void;
  errorHint?: ErrorHintFn;
}
export interface DeferredAgentToolSurfaceDefinition {
  services?: readonly ServiceDef[];
  runtimeTools?: readonly DeferredAgentRuntimeToolDefinition[];
  alwaysOn?: readonly string[];
}
export interface DeferredAgentToolSearchContext<CONTEXT> {
  query: string;
  manifest: readonly DeferredAgentToolManifestEntry[];
  context: CONTEXT;
  runId: string;
  surfaceKey: string;
}
export interface DeferredAgentToolEvent {
  schemaVersion: 1;
  type: 'search' | 'step';
  runId: string;
  surfaceKey: string;
  catalogTools: number;
  baseTools: number;
  pinnedTools: number;
  selectedTools: number;
  activeTools: number;
  activeSchemaBytes: number;
  rejectedNames: number;
  replacementTools: number;
  source: 'catalog' | 'current' | 'durable';
}
export interface DeferredAgentToolCommonConfig<CONTEXT> {
  pins?(input: Parameters<AgentRuntimePrepareStep<CONTEXT>>[0]): readonly string[];
  search: {
    name: string;
    maxQueryBytes: number;
    maxResults: number;
    maxResultBytes: number;
    select?(
      input: DeferredAgentToolSearchContext<CONTEXT>,
    ): readonly string[] | Promise<readonly string[]>;
  };
  activation: {
    maxSelectedTools: number;
    maxActiveTools: number;
    maxSchemaBytes: number;
  };
  /**
   * How every tool's input is advertised — `mountAgent`'s projection options. They belong to
   * the surface, not to a mount: the manifest the selector ranks and `maxSchemaBytes` measures
   * is built with them, so the ceiling holds for the schemas exactly as they are sent.
   */
  extend?: ToolExtend;
  flattenUnionInput?: boolean;
  /** Advertise inputs with no `$ref`, recursion unrolled this many levels. */
  inputRecursionDepth?: number;
  /** The most levels the provider accepts in one input document; deeper nodes open. Absent: no limit. */
  inputNestingDepth?: number;
  observe?(event: DeferredAgentToolEvent): void;
}
export type DeferredAgentToolSurfaceConfig<CONTEXT> = DeferredAgentToolCommonConfig<CONTEXT> &
  (
    | DeferredAgentToolSurfaceDefinition
    | {
        surfaces: Readonly<Record<string, DeferredAgentToolSurfaceDefinition>>;
        selectSurface(input: AgentRuntimeRunContext<CONTEXT>): string;
      }
  );
export interface DeferredResolvedSurface {
  key: string;
  definition: DeferredAgentToolSurfaceDefinition;
  manifest: readonly DeferredAgentToolManifestEntry[];
  byName: ReadonlyMap<string, DeferredAgentToolManifestEntry>;
  searchEntry: DeferredAgentToolManifestEntry;
  alwaysOn: readonly string[];
}
export interface DeferredAgentToolController<CONTEXT> {
  mount(
    runContext: AgentRuntimeRunContext<CONTEXT>,
    config: DeferredAgentToolMountConfig,
  ): AgentToolSet;
  prepareStep(
    applicationPrepareStep?: AgentRuntimePrepareStep<CONTEXT>,
  ): AgentRuntimePrepareStep<CONTEXT>;
  repairToolCall(
    applicationRepairToolCall?: AgentToolCallRepairFunction,
  ): AgentToolCallRepairFunction;
}
