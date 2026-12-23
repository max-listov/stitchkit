import type { z } from 'zod';
import {
  defineRuntimeTool,
  type RuntimeToolDefinitionWithOutput,
  type RuntimeToolPresenters,
} from '../../tools/runtime-tool';
import { AgentContextOverflowError } from '../context-refusal';
import {
  type DeferredAgentToolCommonConfig,
  type DeferredAgentToolMatchSchema,
  type DeferredAgentToolReceipt,
  DeferredAgentToolReceiptSchema,
  DeferredAgentToolSearchInputSchema,
  type DeferredResolvedSurface,
} from '../deferred-tool-types';
import { ranked, schemaBytes, uniqueKnown, utf8Bytes } from './deferred-tool-selection';
import type { AgentRuntimeRunContext } from './runtime';

type SearchDefinition = RuntimeToolDefinitionWithOutput<
  typeof DeferredAgentToolSearchInputSchema,
  typeof DeferredAgentToolReceiptSchema,
  undefined,
  RuntimeToolPresenters<z.output<typeof DeferredAgentToolReceiptSchema>>
>;
/**
 * What the model is told, because it cannot read this file.
 *
 * The old sentence described the purpose and not the contract, so a `NO_MATCH`
 * left nothing to correct: the query is matched as a whole phrase first, and a
 * model that added synonyms got an empty answer indistinguishable from "no such
 * tool" and from "not allowed". Saying how the query is read costs one sentence
 * and turns a dead end into a next step.
 */
const description =
  'Search the tool catalog and activate matching tools; activated tools stay active across steps in this run until budget eviction. ' +
  'The query is matched as one phrase against tool names and descriptions; ' +
  'if nothing matches, its individual words are matched and ranked by word hits. ' +
  'Prefer an exact tool name when known.';

export function placeholderDeferredSearch(name: string): SearchDefinition {
  return defineRuntimeTool({
    name,
    description,
    identity: {
      serviceName: 'agent-runtime',
      action: 'deferred-tool-search',
      method: 'POST',
    },
    input: DeferredAgentToolSearchInputSchema,
    output: DeferredAgentToolReceiptSchema,
    expose: ['AGENT'],
    handler: (): DeferredAgentToolReceipt => ({
      schemaVersion: 1,
      kind: 'stitchkit.deferred-tool-selection',
      status: 'NO_MATCH',
      runId: 'construction',
      surfaceKey: 'construction',
      selected: [],
      matches: [],
      truncated: false,
    }),
  });
}

export function createDeferredSearchTool<CONTEXT>(
  config: DeferredAgentToolCommonConfig<CONTEXT>,
  runContext: AgentRuntimeRunContext<CONTEXT>,
  surface: DeferredResolvedSurface,
): SearchDefinition {
  return defineRuntimeTool({
    name: config.search.name,
    description,
    identity: {
      serviceName: 'agent-runtime',
      action: 'deferred-tool-search',
      method: 'POST',
    },
    input: DeferredAgentToolSearchInputSchema,
    output: DeferredAgentToolReceiptSchema,
    expose: ['AGENT'],
    handler: async ({ input }): Promise<DeferredAgentToolReceipt> => {
      const queryOversized = utf8Bytes(input.query) > config.search.maxQueryBytes;
      // The runtime writes `inactive_call` beside the exact name of a tool the
      // model called while it was inactive. The field is part of the input
      // schema, so a model can set it on a query in words too; there it says
      // nothing about the query, and the query is ranked like any other.
      const inactiveCall =
        input.reason === 'inactive_call' && surface.byName.has(input.query);
      const proposed = queryOversized
        ? []
        : inactiveCall
          ? [input.query]
          : config.search.select
            ? await config.search.select({
                query: input.query,
                manifest: surface.manifest,
                context: runContext.context,
                runId: runContext.run.id,
                surfaceKey: surface.key,
              })
            : ranked(input.query, surface.manifest);
      const known = uniqueKnown(proposed, surface);
      const selected = known.names.slice(0, config.search.maxResults);
      const alwaysOnSet = new Set(surface.alwaysOn);
      const extraSelected = selected.filter((name) => !alwaysOnSet.has(name));
      const candidateActive = [config.search.name, ...surface.alwaysOn, ...extraSelected];
      const refused =
        queryOversized ||
        extraSelected.length > config.activation.maxSelectedTools ||
        candidateActive.length > config.activation.maxActiveTools ||
        schemaBytes(candidateActive, surface) > config.activation.maxSchemaBytes;
      const admitted = refused ? [] : selected;
      const matches: Array<z.infer<typeof DeferredAgentToolMatchSchema>> = [];
      let truncated = known.names.length > selected.length;
      for (const name of selected) {
        const entry = surface.byName.get(name);
        if (!entry) continue;
        const next = [...matches, { name, description: entry.description }];
        if (
          utf8Bytes({
            schemaVersion: 1,
            kind: 'stitchkit.deferred-tool-selection',
            status: 'SELECTED',
            runId: runContext.run.id,
            surfaceKey: surface.key,
            selected: admitted,
            matches: next,
            truncated,
          }) > config.search.maxResultBytes
        ) {
          truncated = true;
          break;
        }
        matches.push({ name, description: entry.description });
      }
      const status = refused
        ? 'SELECTION_REFUSED'
        : inactiveCall && admitted.length > 0
          ? 'SEARCH_REQUIRED'
          : admitted.length > 0
            ? 'SELECTED'
            : 'NO_MATCH';
      let receipt: DeferredAgentToolReceipt = {
        schemaVersion: 1,
        kind: 'stitchkit.deferred-tool-selection',
        status,
        runId: runContext.run.id,
        surfaceKey: surface.key,
        selected: admitted,
        matches,
        truncated,
      };
      if (utf8Bytes(receipt) > config.search.maxResultBytes) {
        receipt = {
          schemaVersion: 1,
          kind: 'stitchkit.deferred-tool-selection',
          status: 'SELECTION_REFUSED',
          runId: runContext.run.id,
          surfaceKey: surface.key,
          selected: [],
          matches: [],
          truncated: true,
        };
      }
      if (utf8Bytes(receipt) > config.search.maxResultBytes) {
        throw new AgentContextOverflowError(
          'Deferred Agent search receipt exceeds its byte ceiling',
        );
      }
      const admittedExtra = receipt.selected.filter((name) => !alwaysOnSet.has(name));
      const observedActive = [config.search.name, ...surface.alwaysOn, ...admittedExtra];
      config.observe?.({
        schemaVersion: 1,
        type: 'search',
        runId: runContext.run.id,
        surfaceKey: surface.key,
        catalogTools: surface.manifest.length,
        baseTools: surface.alwaysOn.length + 1,
        pinnedTools: 0,
        selectedTools: receipt.selected.length,
        activeTools: observedActive.length,
        activeSchemaBytes: schemaBytes(observedActive, surface),
        rejectedNames: known.rejected,
        evictedTools: 0,
        source: 'current',
      });
      return receipt;
    },
  });
}
