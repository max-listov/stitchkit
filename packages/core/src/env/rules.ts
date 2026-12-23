/**
 * Rules that tie variables together, checked in the same pass as the variables.
 *
 * "Set" means a non-empty value reached the definition from some layer; a
 * schema default does not make a variable set. A rule over a variable that is
 * itself invalid is not checked: its own problem is already in the report.
 */
import type { z } from 'zod';
import type { EnvIssue } from './issues';

/** A primitive a condition compares a parsed value against. */
export type EnvConditionValue = string | number | boolean;

export type EnvRule =
  | { readonly kind: 'together'; readonly names: readonly string[] }
  | {
      readonly kind: 'when-set';
      readonly condition: string;
      readonly names: readonly string[];
    }
  | {
      readonly kind: 'when-equal';
      readonly condition: string;
      readonly value: EnvConditionValue;
      readonly names: readonly string[];
    }
  | {
      readonly kind: 'check';
      readonly names: readonly string[];
      /** Whether the parsed values of `names` pass; called only when every one of them parsed. */
      readonly passes: (raw: Readonly<Record<string, string>>) => boolean;
      readonly message: string;
    };

/** Every variable a rule reads, its condition included. */
export function ruleNames(rule: EnvRule): readonly string[] {
  return rule.kind === 'together' || rule.kind === 'check'
    ? rule.names
    : [rule.condition, ...rule.names];
}

/** What the rules see of one pass: which variables were set, and each one's own outcome. */
export interface RuleInput {
  readonly raw: Readonly<Record<string, string>>;
  readonly shape: Readonly<Record<string, z.ZodType>>;
  /** Variables that already have a problem of their own. */
  readonly refused: ReadonlySet<string>;
}

function describeCondition(rule: Exclude<EnvRule, { kind: 'check' }>): string {
  if (rule.kind === 'when-set') return `when ${rule.condition} is set`;
  if (rule.kind === 'when-equal')
    return `when ${rule.condition} is ${JSON.stringify(rule.value)}`;
  return '';
}

function conditionHolds(
  rule: Exclude<EnvRule, { kind: 'check' }>,
  input: RuleInput,
): boolean {
  if (rule.kind === 'together') return true;
  if (input.refused.has(rule.condition)) return false;
  if (rule.kind === 'when-set') return rule.condition in input.raw;
  const schema = input.shape[rule.condition];
  if (schema === undefined) return false;
  const parsed = schema.safeParse(input.raw[rule.condition]);
  return parsed.success && parsed.data === rule.value;
}

/** The problems the rules find, one per variable a rule requires and the environment lacks. */
export function checkRules(rules: readonly EnvRule[], input: RuleInput): EnvIssue[] {
  const issues: EnvIssue[] = [];
  const reported = new Set(input.refused);
  for (const rule of rules) {
    if (rule.kind === 'check') {
      if (rule.names.some((name) => reported.has(name)) || rule.passes(input.raw))
        continue;
      const [first = ''] = rule.names;
      reported.add(first);
      issues.push({ reason: 'check', name: first, message: rule.message });
      continue;
    }
    if (!conditionHolds(rule, input)) continue;
    const missing = rule.names.filter((name) => !(name in input.raw));
    if (rule.kind === 'together') {
      if (missing.length === 0 || missing.length === rule.names.length) continue;
      const set = rule.names.filter((name) => name in input.raw).join(', ');
      for (const name of missing) {
        if (reported.has(name)) continue;
        reported.add(name);
        issues.push({
          reason: 'required-together',
          name,
          message: `is required together with ${set}`,
        });
      }
      continue;
    }
    for (const name of missing) {
      if (reported.has(name)) continue;
      reported.add(name);
      issues.push({
        reason: 'required-when',
        name,
        message: `is required ${describeCondition(rule)}`,
      });
    }
  }
  return issues;
}
