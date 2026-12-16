import type { AgentModelToolContentPart } from '../../agent-parts/model';
import { DeferredAgentToolReceiptSchema } from '../deferred-tool-types';

/**
 * The `tool_reference` blocks a deferred-tool search result becomes on the Anthropic wire.
 *
 * The API expands a reference into the tool's definition where it stands, and leaves a
 * `defer_loading` tool out of the prefix every thinking signature and cache entry covers. A tool
 * found mid-run therefore changes nothing that was already sent. `undefined` when the result
 * names no tool this request defers: a reference to an undeclared tool is a 400.
 */
export function deferredToolReferences(
  part: Extract<AgentModelToolContentPart, { type: 'tool-result' }>,
  deferredNames: ReadonlySet<string>,
): Record<string, unknown>[] | undefined {
  if (deferredNames.size === 0 || part.output.type !== 'json') return undefined;
  const receipt = DeferredAgentToolReceiptSchema.safeParse(part.output.value);
  if (!receipt.success) return undefined;
  const references = receipt.data.selected
    .filter((name) => deferredNames.has(name))
    .map((name) => ({ type: 'tool_reference', tool_name: name }));
  return references.length > 0 ? references : undefined;
}
