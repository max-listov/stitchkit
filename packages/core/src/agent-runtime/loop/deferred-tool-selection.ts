import type { AgentModelMessage } from '../../agent-parts/model';
import { rankToolsByQuery } from '../../tools/internal/rank-tools';
import {
  type DeferredAgentToolManifestEntry,
  DeferredAgentToolReceiptSchema,
  type DeferredResolvedSurface,
} from '../deferred-tool-types';

const encoder = new TextEncoder();
export function utf8Bytes(value: unknown): number {
  return encoder.encode(typeof value === 'string' ? value : JSON.stringify(value))
    .byteLength;
}
export function positive(name: string, value: number): void {
  if (!Number.isInteger(value) || value <= 0)
    throw new Error(`${name} must be a positive integer`);
}
export function uniqueKnown(
  names: readonly string[],
  surface: DeferredResolvedSurface,
): { names: string[]; rejected: number } {
  const seen = new Set<string>();
  let rejected = 0;
  for (const name of names) {
    if (seen.has(name) || !surface.byName.has(name)) {
      rejected += 1;
      continue;
    }
    seen.add(name);
  }
  return { names: [...seen], rejected };
}
export function schemaBytes(
  names: readonly string[],
  surface: DeferredResolvedSurface,
): number {
  let bytes = 0;
  for (const name of names) {
    const entry =
      name === surface.searchEntry.name ? surface.searchEntry : surface.byName.get(name);
    if (entry) bytes += utf8Bytes(entry);
  }
  return bytes;
}
/**
 * Rank the catalog against a query, whole phrase first and words after.
 *
 * The whole trimmed query used to be the only needle, so a model that did the
 * natural thing — naming the tool and adding the words it expected to find,
 * `resource_clock time timezone` — got `NO_MATCH` from a catalog that held
 * `resource_clock: Current server time and timezone.`, while the bare name
 * selected it. An empty answer is indistinguishable from "no such tool" and
 * from "you are not allowed", so the model learned nothing it could act on and
 * the fix was to guess a shorter query.
 *
 * The phrase pass is unchanged and still wins: every query that selected
 * something before selects the same things in the same order. Only when it
 * finds nothing do the words get their turn, ranked by how many of them an
 * entry matches — deterministic, and a fallback rather than a second ranking
 * competing with the first.
 */
export function ranked(
  query: string,
  manifest: readonly DeferredAgentToolManifestEntry[],
): string[] {
  return rankToolsByQuery(query, manifest).map((entry) => entry.name);
}
export interface CumulativeSelectionResult {
  readonly selected: string[];
  readonly evictedTools: number;
  readonly source: 'catalog' | 'durable';
  readonly overflowedLatest: boolean;
}

export interface CumulativeSelectionBudget {
  readonly maxSelectedTools: number;
  readonly maxActiveTools: number;
  readonly maxSchemaBytes: number;
}

function extractValidReceiptNames(
  message: AgentModelMessage,
  searchName: string,
  runId: string | undefined,
  surface: DeferredResolvedSurface,
): { names: string[]; validReceipts: number } {
  if (message.role !== 'tool' || typeof message.content === 'string') {
    return { names: [], validReceipts: 0 };
  }
  const batch: string[] = [];
  let validReceipts = 0;
  for (const part of message.content) {
    if (part.type !== 'tool-result' || part.toolName !== searchName) continue;
    if (part.output.type !== 'json') continue;
    const parsed = DeferredAgentToolReceiptSchema.safeParse(part.output.value);
    if (
      !parsed.success ||
      (runId !== undefined && parsed.data.runId !== runId) ||
      parsed.data.surfaceKey !== surface.key
    ) {
      continue;
    }
    const known = uniqueKnown(parsed.data.selected, surface);
    if (known.rejected > 0 || known.names.length !== parsed.data.selected.length)
      continue;
    batch.push(...known.names);
    validReceipts += 1;
  }
  return { names: uniqueKnown(batch, surface).names, validReceipts };
}

/**
 * Every catalog tool a search receipt in `messages` names, in the order first named, from any
 * run of this surface and whether or not it was evicted since: what a provider that expands
 * tool references in place must still be able to resolve.
 */
export function referencedTools(
  messages: readonly AgentModelMessage[],
  searchName: string,
  surface: DeferredResolvedSurface,
  baseNames: readonly string[],
): string[] {
  const names = new Set<string>();
  for (const message of messages) {
    for (const name of extractValidReceiptNames(message, searchName, undefined, surface)
      .names) {
      names.add(name);
    }
  }
  for (const name of baseNames) names.delete(name);
  return [...names];
}

/** Return whether `messages` contain at least one valid deferred search receipt for `(runId, surface.key)`. */
export function hasValidSelectionReceipt(
  messages: readonly AgentModelMessage[],
  searchName: string,
  runId: string,
  surface: DeferredResolvedSurface,
): boolean {
  for (const message of messages) {
    if (extractValidReceiptNames(message, searchName, runId, surface).validReceipts > 0) {
      return true;
    }
  }
  return false;
}

/**
 * Reconstruct cumulative per-run tool selection purely from durable messages.
 *
 * Selected tools are appended in activation order (preserving prompt-cache
 * prefixes across steps) and evicted deterministically by least-recently-used
 * order (tie-break: earliest insertion) whenever admitting a new tool would
 * exceed `maxSelectedTools`, `maxActiveTools`, or `maxSchemaBytes`.
 */
export function cumulativeSelection(
  messages: readonly AgentModelMessage[],
  searchName: string,
  runId: string,
  surface: DeferredResolvedSurface,
  baseNames: readonly string[],
  baseBytes: number,
  budget: CumulativeSelectionBudget,
): CumulativeSelectionResult {
  const baseSet = new Set(baseNames);
  const order: string[] = [];
  const lastUsed = new Map<string, number>();
  const bytesByName = new Map<string, number>();
  let orderBytes = 0;
  let tick = 0;
  let evictedTools = 0;
  let found = false;
  let overflowedLatest = false;

  const fits = (extraCount: number, extraBytes: number): boolean =>
    order.length + extraCount <= budget.maxSelectedTools &&
    baseNames.length + order.length + extraCount <= budget.maxActiveTools &&
    baseBytes + orderBytes + extraBytes <= budget.maxSchemaBytes;

  for (const message of messages) {
    if (typeof message.content === 'string') continue;

    if (message.role === 'assistant') {
      for (const part of message.content) {
        if (part.type === 'tool-call' && lastUsed.has(part.toolName)) {
          tick += 1;
          lastUsed.set(part.toolName, tick);
        }
      }
      continue;
    }

    if (message.role !== 'tool') continue;

    // Refresh recency for non-search tool results BEFORE admitting search receipts
    // in the same step so parallel `[tool_a(), tool_search('b')]` keeps `tool_a` warm.
    for (const part of message.content) {
      if (
        part.type === 'tool-result' &&
        part.toolName !== searchName &&
        lastUsed.has(part.toolName)
      ) {
        tick += 1;
        lastUsed.set(part.toolName, tick);
      }
    }

    const { names: stepNames, validReceipts } = extractValidReceiptNames(
      message,
      searchName,
      runId,
      surface,
    );
    if (validReceipts === 0) continue;

    found = true;
    if (stepNames.length === 0) continue;
    overflowedLatest = false;
    const stepProtected = new Set<string>();

    for (const name of stepNames) {
      if (baseSet.has(name)) continue;
      if (lastUsed.has(name)) {
        tick += 1;
        lastUsed.set(name, tick);
        stepProtected.add(name);
        continue;
      }
      const entryBytes = schemaBytes([name], surface);
      if (
        baseNames.length + 1 > budget.maxActiveTools ||
        baseBytes + entryBytes > budget.maxSchemaBytes
      ) {
        overflowedLatest = true;
        continue;
      }

      while (!fits(1, entryBytes)) {
        let victimIndex = -1;
        let victimTick = Number.POSITIVE_INFINITY;
        for (let i = 0; i < order.length; i += 1) {
          const candidate = order[i];
          if (candidate === undefined || stepProtected.has(candidate)) continue;
          const usedAt = lastUsed.get(candidate) ?? 0;
          if (usedAt < victimTick) {
            victimTick = usedAt;
            victimIndex = i;
          }
        }
        if (victimIndex < 0) break;
        const [evicted] = order.splice(victimIndex, 1);
        if (evicted !== undefined) {
          orderBytes -= bytesByName.get(evicted) ?? 0;
          bytesByName.delete(evicted);
          lastUsed.delete(evicted);
          evictedTools += 1;
        }
      }

      if (!fits(1, entryBytes)) continue;
      order.push(name);
      bytesByName.set(name, entryBytes);
      orderBytes += entryBytes;
      tick += 1;
      lastUsed.set(name, tick);
      stepProtected.add(name);
    }
  }

  return {
    selected: order,
    evictedTools,
    source: found ? 'durable' : 'catalog',
    overflowedLatest,
  };
}
