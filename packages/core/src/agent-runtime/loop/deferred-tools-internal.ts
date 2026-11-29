import type { AgentToolSet } from '../../tools/agent-tools';
import type {
  AgentToolCallRepairFunction,
  AgentToolCallRepairInput,
} from '../providers/models-driver-step';

const DEFERRED_REPAIR_SYMBOL = Symbol.for('stitchkit.agent-runtime.deferred-repair');
const DEFERRED_REPAIR_BASE_SYMBOL = Symbol.for('stitchkit.agent-runtime.deferred-repair-base');
const DEFERRED_CATALOG_SYMBOL = Symbol.for('stitchkit.agent-runtime.deferred-catalog');

/**
 * Attach a first-class deferred repair hook onto the mounted `AgentToolSet` (and its
 * search tool entry so shallow spreads like `{ ...deferred.mount(...), extra }` preserve it).
 */
export function registerDeferredToolRepair(
  tools: AgentToolSet,
  repair: AgentToolCallRepairFunction,
  searchName?: string,
): void {
  Object.defineProperty(tools, DEFERRED_REPAIR_SYMBOL, {
    value: repair,
    enumerable: false,
    configurable: true,
  });
  if (searchName !== undefined) {
    const search = tools[searchName];
    if (search && typeof search === 'object') {
      Object.defineProperty(search, DEFERRED_REPAIR_SYMBOL, {
        value: repair,
        enumerable: false,
        configurable: true,
      });
    }
  }
}

export function deferredToolRepair(
  tools: AgentToolSet | undefined,
): AgentToolCallRepairFunction | undefined {
  if (!tools) return undefined;
  const direct = Reflect.get(tools, DEFERRED_REPAIR_SYMBOL);
  if (typeof direct === 'function') return direct;
  for (const tool of Object.values(tools)) {
    if (tool && typeof tool === 'object') {
      const candidate = Reflect.get(tool, DEFERRED_REPAIR_SYMBOL);
      if (typeof candidate === 'function') return candidate;
    }
  }
  return undefined;
}

export function markDeferredRepairWrapper(
  wrapper: AgentToolCallRepairFunction,
  base: AgentToolCallRepairFunction,
): AgentToolCallRepairFunction {
  Object.defineProperty(wrapper, DEFERRED_REPAIR_BASE_SYMBOL, {
    value: base,
    enumerable: false,
    configurable: true,
  });
  return wrapper;
}

/**
 * Compose an explicit `repairToolCall` hook with a fallback repair hook (such as one
 * attached to a mounted deferred tool set), deduplicating when `primary` equals or
 * already wraps `secondary`.
 */
export function chainRepairHooks(
  primary: AgentToolCallRepairFunction | undefined,
  secondary: AgentToolCallRepairFunction | undefined,
): AgentToolCallRepairFunction | undefined {
  if (!primary) return secondary;
  if (!secondary) return primary;
  if (
    primary === secondary ||
    Reflect.get(primary, DEFERRED_REPAIR_BASE_SYMBOL) === secondary
  ) {
    return primary;
  }
  return async (input) => (await primary(input)) ?? secondary(input);
}

export function registerDeferredToolCatalog(
  tools: AgentToolSet,
  searchName: string,
  names: ReadonlySet<string>,
): void {
  const search = tools[searchName];
  if (search && typeof search === 'object') {
    Object.defineProperty(search, DEFERRED_CATALOG_SYMBOL, {
      value: names,
      enumerable: false,
      configurable: true,
    });
  }
}

export function deferredToolCatalog(
  tools: AgentToolSet,
  searchName: string,
): ReadonlySet<string> | undefined {
  const search = tools[searchName];
  if (!search || typeof search !== 'object') return undefined;
  const candidate = Reflect.get(search, DEFERRED_CATALOG_SYMBOL);
  return candidate instanceof Set ? candidate : undefined;
}

export function repairedSearchCall(
  toolCall: AgentToolCallRepairInput['toolCall'],
  searchName: string,
): AgentToolCallRepairInput['toolCall'] {
  return {
    ...toolCall,
    toolName: searchName,
    input: JSON.stringify({ query: toolCall.toolName, reason: 'inactive_call' }),
  };
}
