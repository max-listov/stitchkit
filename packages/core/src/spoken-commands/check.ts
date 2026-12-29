/** Checks what was named against the list of this moment, before anything is carried out. */
import { spokenErrors } from './contract';
import type {
  SpokenCommandManifest,
  SpokenOption,
  SpokenRange,
  SpokenSlotManifest,
} from './manifest';

const { errors } = spokenErrors;

type Named = Readonly<Record<string, string | number>>;
type Problem = 'missing' | 'unknown-slot' | 'wrong-type' | 'nothing-to-name';

/** What was named, one value for every slot, and whether one of the things needs a person to confirm. */
export interface CheckedNamed {
  readonly values: Readonly<Record<string, string | number | undefined>>;
  readonly confirm: boolean;
}

/** Whether `value` is one of the steps counted from `min`; the tolerance is for `0.1 + 0.2`. */
function isOnStep(value: number, { min, step }: SpokenRange): boolean {
  if (step === undefined) return true;
  const steps = (value - min) / step;
  return Math.abs(steps - Math.round(steps)) < 1e-6;
}

/** Refuses a name, a number or a slot that the list of this moment does not have. */
export function checkNamed(
  command: string,
  declared: readonly string[],
  slots: SpokenCommandManifest['slots'],
  named: Named,
): CheckedNamed {
  const invalid = (slot: string, problem: Problem) =>
    errors.SPOKEN_NAMING_INVALID({ details: { command, slot, problem } });
  const namedIn = (slot: string) =>
    Object.hasOwn(named, slot) ? named[slot] : undefined;

  function option(
    slot: string,
    value: string | number,
    options: readonly SpokenOption[],
  ) {
    if (typeof value !== 'string') throw invalid(slot, 'wrong-type');
    const found = options.find((entry) => entry.value === value);
    if (!found) throw errors.SPOKEN_NAME_GONE({ details: { command, slot, value } });
    return found.confirm === true;
  }

  function number(slot: string, value: string | number, range: SpokenRange) {
    if (typeof value !== 'number') throw invalid(slot, 'wrong-type');
    if (value < range.min || value > range.max || !isOnStep(value, range)) {
      throw errors.SPOKEN_NUMBER_REFUSED({ details: { command, slot, value, ...range } });
    }
    return false;
  }

  /** What the choice in the slot it depends on leaves for this one. */
  function chosen<T>(slot: string, of: string, choices: Readonly<Record<string, T>>): T {
    const choice = namedIn(of);
    const left =
      typeof choice === 'string' && Object.hasOwn(choices, choice)
        ? choices[choice]
        : undefined;
    if (left === undefined) throw invalid(slot, 'nothing-to-name');
    return left;
  }

  /** Checks one value and says whether it needs a confirmation. */
  function check(
    slot: string,
    told: SpokenSlotManifest,
    value: string | number,
  ): boolean {
    switch (told.kind) {
      case 'one':
        return option(slot, value, told.options);
      case 'one-of':
        return option(slot, value, chosen(slot, told.of, told.options));
      case 'number':
        return number(slot, value, told.range);
      case 'number-of':
        return number(slot, value, chosen(slot, told.of, told.ranges));
      case 'words':
        if (typeof value !== 'string') throw invalid(slot, 'wrong-type');
        return false;
    }
  }

  for (const slot of Object.keys(named)) {
    if (!declared.includes(slot)) throw invalid(slot, 'unknown-slot');
  }
  // A slot that decides comes first: a device that is gone is not reported as a mode that is.
  const order = [...declared].sort(
    (left, right) => rank(slots[left]) - rank(slots[right]),
  );
  const values: Record<string, string | number | undefined> = {};
  let confirm = false;
  for (const slot of order) {
    const told = Object.hasOwn(slots, slot) ? slots[slot] : undefined;
    const value = namedIn(slot);
    values[slot] = value;
    if (value === undefined) {
      if (told && !told.optional) throw invalid(slot, 'missing');
      continue;
    }
    if (!told) throw invalid(slot, 'nothing-to-name');
    confirm = check(slot, told, value) || confirm;
  }
  return { values, confirm };
}

const rank = (slot: SpokenSlotManifest | undefined) => (slot && 'of' in slot ? 1 : 0);
