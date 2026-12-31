/** `stitchkit/application/admission`: the one admission of `stitchkit/application`, without Zod and the kernel. */
import { describe, expect, test } from 'bun:test';
import { BoundedAdmissionPolicySchema } from '../src/application/admission-schema';
import * as application from '../src/entrypoints/application';
import * as admission from '../src/entrypoints/application/admission';
import { loadedBy } from './support/loaded-by';

const isTaken = (policy: unknown): boolean => {
  try {
    // @ts-expect-error any value at all is handed over here
    admission.createBoundedAdmission({ policy });
    return true;
  } catch (error) {
    expect(error).toBeInstanceOf(TypeError);
    return false;
  }
};

describe('stitchkit/application/admission', () => {
  test('loads no package, and is the admission of stitchkit/application', () => {
    expect(loadedBy('entrypoints/application/admission.ts').packages).toEqual([]);
    expect(loadedBy('entrypoints/application.ts').packages).toContain('zod');
    for (const [name, value] of Object.entries(admission))
      expect(Object.entries(application)).toContainEqual([name, value]);
  });

  test('takes a policy exactly when its schema does', () => {
    const rate = { limit: 1, intervalMs: 1 };
    const values = [
      ...[undefined, null, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY],
      ...['1', true, 2 ** 53, 1, 1000, {}, [], rate, { ...rate, more: 1 }, () => rate],
    ];
    const full = {
      global: { maxConcurrent: 1, rate },
      perKey: { maxKeys: 1, maxConcurrent: 1, rate },
    };
    const resolved = { global: full.global, perKey: { maxKeys: 1, limits: () => rate } };
    const policies: unknown[] = [...values, full, resolved, { ...full, more: 1 }];
    for (const value of values) {
      for (const policy of [full, resolved]) {
        policies.push({ ...policy, global: value }, { ...policy, perKey: value });
        for (const field of ['maxConcurrent', 'rate', 'more'])
          policies.push({ ...policy, global: { ...policy.global, [field]: value } });
        for (const field of ['maxKeys', 'maxConcurrent', 'rate', 'limits', 'more'])
          policies.push({ ...policy, perKey: { ...policy.perKey, [field]: value } });
      }
      for (const field of ['limit', 'intervalMs', 'more'])
        policies.push({
          global: { maxConcurrent: 1, rate: { ...rate, [field]: value } },
        });
    }
    const taken = policies.filter(isTaken);
    expect(taken).toEqual(
      policies.filter((policy) => BoundedAdmissionPolicySchema.safeParse(policy).success),
    );
    expect(taken.length).toBeGreaterThan(10);
    expect(policies.length - taken.length).toBeGreaterThan(100);
  });

  test('keeps its own copy of the policy, and its answers cannot be changed', () => {
    const policy = { global: { maxConcurrent: 1 } };
    const one = admission.createBoundedAdmission({ policy });
    policy.global.maxConcurrent = 5;
    expect(one.acquire().outcome).toBe('leased');
    expect(one.acquire()).toEqual({ outcome: 'refused', reason: 'global-concurrency' });
    const snapshot = one.getSnapshot();
    expect(Object.isFrozen(snapshot) && Object.isFrozen(snapshot.refusals)).toBe(true);
    expect(application.BoundedAdmissionSnapshotSchema.parse(snapshot)).toEqual(snapshot);
    one.acquire();
    expect(snapshot.refusals['global-concurrency']).toBe(1);
  });
});
