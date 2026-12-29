/** Reads the live lists of a command into what a reader is told. */
import type { SpokenCommand } from './command';
import type {
  SpokenCommandManifest,
  SpokenOption,
  SpokenRange,
  SpokenSlotManifest,
} from './manifest';
import type { NumberOfSlot, OneOfSlot, SpokenSlot } from './slots';

type OneManifest = Extract<SpokenSlotManifest, { kind: 'one' }>;
type Dependent =
  | OneOfSlot<string, string, unknown>
  | NumberOfSlot<string, string, unknown>;

/** The options as they are told; an option of the product may carry more than that. */
function optionsOf(
  where: string,
  options: readonly SpokenOption[],
): OneManifest['options'] {
  const seen = new Set<string>();
  return options.map(({ value, names, confirm }) => {
    if (seen.has(value)) throw new Error(`${where} offers "${value}" twice`);
    seen.add(value);
    return { value, names: [...names], ...(confirm !== undefined && { confirm }) };
  });
}

/** A slot that stands on its own, or `undefined` when it has nothing to offer now. */
function describeOwn(
  where: string,
  slot: Exclude<SpokenSlot, Dependent>,
): SpokenSlotManifest | undefined {
  const common = { asks: slot.asks, optional: slot.optional };
  if (slot.kind === 'words') return { kind: 'words', ...common };
  if (slot.kind === 'number') {
    const range = slot.range();
    return range && { kind: 'number', ...common, range };
  }
  const options = optionsOf(where, slot.options());
  return options.length === 0 ? undefined : { kind: 'one', ...common, options };
}

/** One dependent slot, filled in choice by choice. */
function collectDependent(where: string, slot: Dependent) {
  const common = { asks: slot.asks, optional: slot.optional, of: slot.of };
  if (slot.kind === 'number-of') {
    const ranges = new Map<string, SpokenRange>();
    return {
      read(chosen: string): (() => void) | undefined {
        const range = slot.range(chosen);
        return range && (() => void ranges.set(chosen, range));
      },
      described: (): SpokenSlotManifest | undefined =>
        ranges.size === 0
          ? undefined
          : { kind: 'number-of', ...common, ranges: Object.fromEntries(ranges) },
    };
  }
  const lists = new Map<string, OneManifest['options']>();
  return {
    read(chosen: string): (() => void) | undefined {
      const options = optionsOf(`${where} for "${chosen}"`, slot.options(chosen));
      return options.length === 0 ? undefined : () => void lists.set(chosen, options);
    },
    described: (): SpokenSlotManifest | undefined =>
      lists.size === 0
        ? undefined
        : { kind: 'one-of', ...common, options: Object.fromEntries(lists) },
  };
}

/**
 * What can be named now, or `undefined` when the command cannot be asked for: it is not available, or
 * a required slot has nothing to offer. A choice that leaves a required slot with nothing is left out:
 * a device without modes is not one to set the mode of.
 */
export function describeSlots(
  id: string,
  command: SpokenCommand,
): SpokenCommandManifest['slots'] | undefined {
  if (!command.available()) return undefined;
  const declared = Object.entries(command.slots);
  const found = new Map<string, SpokenSlotManifest>();
  for (const [name, slot] of declared) {
    if ('of' in slot) continue;
    const own = describeOwn(`${id}.${name}`, slot);
    if (own) found.set(name, own);
  }
  for (const [parentName, parent] of [...found]) {
    if (parent.kind !== 'one') continue;
    const dependents = declared.flatMap(([name, slot]) =>
      'of' in slot && slot.of === parentName
        ? [{ name, slot, collected: collectDependent(`${id}.${name}`, slot) }]
        : [],
    );
    if (dependents.length === 0) continue;
    const options = parent.options.filter(({ value }) => {
      const reads = dependents.map(({ slot, collected }) => ({
        slot,
        keep: collected.read(value),
      }));
      if (reads.some(({ slot, keep }) => !keep && !slot.optional)) return false;
      for (const { keep } of reads) keep?.();
      return true;
    });
    if (options.length === 0) found.delete(parentName);
    else found.set(parentName, { ...parent, options });
    for (const { name, collected } of dependents) {
      const described = collected.described();
      if (described) found.set(name, described);
    }
  }
  const slots: SpokenCommandManifest['slots'] = {};
  for (const [name, slot] of declared) {
    const described = found.get(name);
    if (described) slots[name] = described;
    else if (!slot.optional) return undefined;
  }
  return slots;
}
