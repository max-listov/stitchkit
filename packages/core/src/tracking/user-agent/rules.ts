/*!
 * The rule matching is ported from UAParser.js 1.0.42
 * (https://github.com/faisalman/ua-parser-js/tree/1.0.42) and rewritten into
 * StitchKit's rule shape.
 *
 * MIT License
 *
 * Copyright (c) 2012-2025 Faisal Salman <f@faisalman.com>
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

/**
 * How a rule fills a field from a matched pattern. The n-th take reads the n-th
 * capture group, whether it uses it or not, so a fixed value still occupies its
 * position.
 */
export type Take<F extends string> =
  | F
  | { readonly field: F; readonly value: string }
  | { readonly field: F; readonly derive: (capture: string) => string | undefined };

/** Patterns tried in order; the first that matches fills the fields its takes name. */
export interface Rule<F extends string> {
  readonly patterns: readonly RegExp[];
  readonly takes: readonly Take<F>[];
}

/**
 * A value chosen by the text a capture contains: the first entry with a needle
 * inside the capture (case aside) wins; `null` is an entry that names no value.
 * Without a match the capture stands, or `otherwise` when the table has one.
 */
export interface LookupTable {
  readonly entries: readonly (readonly [string | null, readonly string[]])[];
  readonly otherwise?: string;
}

/** A user agent longer than this is read only up to it. */
const MAX_USER_AGENT_LENGTH = 500;

export function lookup(capture: string, table: LookupTable): string | undefined {
  const text = capture.toLowerCase();
  for (const [value, needles] of table.entries) {
    if (needles.some((needle) => text.includes(needle.toLowerCase())))
      return value ?? undefined;
  }
  return table.otherwise ?? capture;
}

export const lowerCase = (capture: string): string => capture.toLowerCase();
export const withoutLeadingSpace = (capture: string): string =>
  capture.replace(/^\s+/, '');

/** Rule builders bound to one result's fields, so a table names only fields it has. */
export function ruleKit<F extends string>() {
  return {
    rule: (patterns: readonly RegExp[], ...takes: readonly Take<F>[]): Rule<F> => ({
      patterns,
      takes,
    }),
    fixed: (field: F, value: string): Take<F> => ({ field, value }),
    derived: (field: F, derive: (capture: string) => string | undefined): Take<F> => ({
      field,
      derive,
    }),
    replaced: (field: F, pattern: RegExp, replacement: string): Take<F> => ({
      field,
      derive: (capture) => capture.replace(pattern, replacement),
    }),
    lookedUp: (field: F, table: LookupTable): Take<F> => ({
      field,
      derive: (capture) => lookup(capture, table),
    }),
  };
}

/** The user agent as the rules read it: an overlong one is cut, after its leading space. */
export function readableUserAgent(userAgent: string): string {
  if (userAgent.length <= MAX_USER_AGENT_LENGTH) return userAgent;
  return userAgent.replace(/^\s+/, '').slice(0, MAX_USER_AGENT_LENGTH);
}

/** The fields of the first rule whose pattern matches; an empty capture is no value. */
export function matchRules<F extends string>(
  userAgent: string,
  rules: readonly Rule<F>[],
): Partial<Record<F, string>> {
  for (const rule of rules) {
    for (const pattern of rule.patterns) {
      const match = pattern.exec(userAgent);
      if (!match) continue;
      const found: Partial<Record<F, string>> = {};
      rule.takes.forEach((take, index) => {
        const capture = match[index + 1] || undefined;
        if (typeof take === 'string') found[take] = capture;
        else if ('value' in take) found[take.field] = take.value;
        else found[take.field] = capture === undefined ? undefined : take.derive(capture);
      });
      return found;
    }
  }
  return {};
}
