import { describe, expect, test } from 'bun:test';
import { assertCiEvidence, expectedCiEvidence } from './ci-evidence';
import { type CiPlan, planCi } from './ci-plan';

function context(plan: CiPlan, phase: 'assembly' | 'result') {
  const jobs: Record<string, { result: string; outputs?: Record<string, string> }> = {};
  for (const [job, required] of Object.entries(expectedCiEvidence(plan, phase))) {
    jobs[job] = { result: required ? 'success' : 'skipped' };
  }
  jobs.plan = { result: 'success', outputs: { json: JSON.stringify(plan) } };
  return jobs;
}

describe('named CI evidence', () => {
  for (const [target, path] of [
    ['core', 'packages/core/src/index.ts'],
    ['tui', 'packages/tui/src/index.ts'],
    ['macos', 'packages/macos/Sources/StitchApp.swift'],
    ['create-stitchkit', 'packages/create-stitchkit/template/project.json'],
  ]) {
    const plan = planCi({
      event: 'push',
      subject: 'fix: package',
      changedPaths: [path ?? ''],
    });
    test(`${target}: selected successes and unselected skips satisfy both boundaries`, () => {
      for (const phase of ['assembly', 'result'] satisfies Array<'assembly' | 'result'>) {
        expect(() => assertCiEvidence(context(plan, phase), phase)).not.toThrow();
        for (const [job, required] of Object.entries(expectedCiEvidence(plan, phase))) {
          if (!required) continue;
          // `abandoned`: GitHub found no runner for the job (a macOS queue at capacity).
          for (const result of [
            'skipped',
            'failure',
            'cancelled',
            'abandoned',
            'missing',
          ]) {
            const needs = context(plan, phase);
            if (result === 'missing') delete needs[job];
            else needs[job] = { ...needs[job], result };
            // Refused by name: the job and what it reported, never a bare schema error.
            expect(() => assertCiEvidence(needs, phase)).toThrow(
              job === 'plan'
                ? 'CI evidence plan did not succeed'
                : `CI evidence ${job}: required success, received ${result}`,
            );
          }
        }
      }
    });
  }

  test('core qualification requires the shared producer and native execution before assembly', () => {
    const plan = planCi({ event: 'schedule', subject: '', changedPaths: [] });
    const expected = expectedCiEvidence(plan, 'assembly');
    expect(expected['darwin-native']).toBe(true);
    expect(expected['universal-native-build']).toBe(true);
    expect(expected['universal-native-run']).toBe(true);
    for (const job of [
      'darwin-native',
      'universal-native-build',
      'universal-native-run',
    ]) {
      const needs = context(plan, 'assembly');
      needs[job] = { result: 'failure' };
      expect(() => assertCiEvidence(needs, 'assembly')).toThrow(job);
    }
  });

  test('result requires artifacts precisely when publication artifacts were selected', () => {
    const ordinary = planCi({ event: 'push', subject: 'fix: docs', changedPaths: [] });
    expect(() => assertCiEvidence(context(ordinary, 'result'), 'result')).not.toThrow();
    const needs = context(ordinary, 'result');
    needs.artifacts = { result: 'failure' };
    expect(() => assertCiEvidence(needs, 'result')).toThrow('artifacts');
  });

  test('missing, malformed and contradictory plan outputs are refused', () => {
    const plan = planCi({ event: 'schedule', subject: '', changedPaths: [] });
    for (const json of ['{', 'null', JSON.stringify({ ...plan, portable: false })]) {
      const needs = context(plan, 'assembly');
      needs.plan = { result: 'success', outputs: { json } };
      expect(() => assertCiEvidence(needs, 'assembly')).toThrow();
    }
    const needs = context(plan, 'assembly');
    needs.plan = { result: 'success' };
    expect(() => assertCiEvidence(needs, 'assembly')).toThrow('JSON is missing');
  });
});
