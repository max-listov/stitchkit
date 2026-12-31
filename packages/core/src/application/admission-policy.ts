/** The policy of a bounded admission, read once: a copy that a later change of the caller's object leaves alone. */
import { assertPositiveSafeInteger } from '../internal/positive-integer';
import type {
  BoundedAdmissionPerKeyLimits,
  BoundedAdmissionPolicy,
  BoundedRateBudget,
} from './admission-schema';

const PREFIX = 'createBoundedAdmission';

/** An object with these fields and no other: a misspelt limit is refused, not ignored. */
function assertFields(name: string, value: unknown, fields: readonly string[]): void {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new TypeError(`${PREFIX} ${name} must be an object`);
  for (const key of Object.keys(value))
    if (!fields.includes(key))
      throw new TypeError(
        `${PREFIX} ${name} has an unknown field ${JSON.stringify(key)}`,
      );
}

const assertLimit = (name: string, value: number) =>
  assertPositiveSafeInteger(`${PREFIX} ${name}`, value, TypeError, { absent: 'refused' });

function readRate(name: string, given: BoundedRateBudget | undefined) {
  if (given === undefined) return {};
  assertFields(name, given, ['limit', 'intervalMs']);
  const { limit, intervalMs } = given;
  assertLimit(`${name}.limit`, limit);
  assertLimit(`${name}.intervalMs`, intervalMs);
  return { rate: { limit, intervalMs } };
}

/** The ceiling of one key, as `perKey` has it or as its resolver answers. */
export function readPerKeyLimits(
  name: string,
  given: BoundedAdmissionPerKeyLimits,
): BoundedAdmissionPerKeyLimits {
  assertFields(name, given, ['maxConcurrent', 'rate']);
  const { maxConcurrent, rate } = given;
  assertLimit(`${name}.maxConcurrent`, maxConcurrent);
  return { maxConcurrent, ...readRate(`${name}.rate`, rate) };
}

function readPerKey(
  given: NonNullable<BoundedAdmissionPolicy['perKey']>,
): NonNullable<BoundedAdmissionPolicy['perKey']> {
  assertFields('perKey', given, ['maxKeys', 'maxConcurrent', 'rate', 'limits']);
  const { maxKeys, limits, maxConcurrent, rate } = given;
  assertLimit('perKey.maxKeys', maxKeys);
  if (limits === undefined)
    return {
      maxKeys,
      ...readPerKeyLimits('perKey', {
        maxConcurrent,
        ...(rate !== undefined && { rate }),
      }),
    };
  if (typeof limits !== 'function')
    throw new TypeError(`${PREFIX} perKey.limits must be a function of the key`);
  if (maxConcurrent !== undefined || rate !== undefined)
    throw new TypeError(
      `${PREFIX} perKey has either limits or one ceiling for every key`,
    );
  return { maxKeys, limits };
}

/** Refuses a policy that has no finite bound where it has to have one. */
export function readAdmissionPolicy(
  given: BoundedAdmissionPolicy,
): BoundedAdmissionPolicy {
  assertFields('policy', given, ['global', 'perKey']);
  return {
    global: readPerKeyLimits('global', given.global),
    ...(given.perKey !== undefined && { perKey: readPerKey(given.perKey) }),
  };
}
