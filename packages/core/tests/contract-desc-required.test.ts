/**
 * `desc` is what a model reads to decide whether to call a tool, so every endpoint carries one.
 * An endpoint without it — written in JavaScript or assembled at runtime — was refused by a
 * `TypeError` from inside `defineContract` (`ep.desc.trim`), and in TypeScript by an overload error
 * about a missing `scope`. Both now name the contract, the endpoint and `desc`.
 */
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { defineContract, type EndpointDef } from '../src/entrypoints/contract';
import { compileSnippets, TYPECHECK_TIMEOUT_MS } from './support/guide-snippets';

/** An endpoint as untyped code hands it over: the type system never saw it. */
function untyped(endpoint: Record<string, unknown>): Record<string, EndpointDef> {
  // Boundary cast: this test stands in for JavaScript callers, which no type check reaches.
  // @ts-expect-error not what the type asks for: the test hands over exactly this
  return { list: endpoint };
}

describe('defineContract requires desc', () => {
  test('an endpoint without desc names the contract, the endpoint and desc', () => {
    expect(() =>
      defineContract(
        { prefix: 'notes' },
        untyped({ method: 'GET', path: '/', output: z.string() }),
      ),
    ).toThrow('Contract "notes": endpoint "list" requires desc');
  });

  test('a desc that is not a string is refused the same way', () => {
    expect(() =>
      defineContract(
        { prefix: 'notes' },
        untyped({ method: 'GET', path: '/', desc: 42 }),
      ),
    ).toThrow('Contract "notes": endpoint "list" requires desc');
  });

  test('an empty desc keeps its own refusal', () => {
    expect(() =>
      defineContract(
        { prefix: 'notes' },
        { list: { method: 'GET', path: '/', desc: '  ' } },
      ),
    ).toThrow('Contract "notes": endpoint "list" has an empty desc');
  });

  test('a contract with desc is defined, with and without a scope', () => {
    const open = defineContract(
      { prefix: 'notes' },
      { list: { method: 'GET', path: '/', desc: 'List' } },
    );
    const scoped = defineContract(
      { prefix: 'notes', scope: 'user' },
      { list: { method: 'GET', path: '/', desc: 'List' } },
    );
    expect(open.endpoints.list.desc).toBe('List');
    expect(scoped.meta.scope).toBe('user');
  });

  test(
    'TypeScript names desc, not scope, for an endpoint without one',
    () => {
      const [unscoped, scoped, valid] = compileSnippets(
        [
          `import { defineContract } from 'stitchkit'
import { z } from 'zod'
defineContract({ prefix: 'notes' }, { list: { method: 'GET', path: '/', output: z.string() } })`,
          `import { defineContract } from 'stitchkit'
import { z } from 'zod'
defineContract({ prefix: 'notes', scope: 'user' }, { list: { method: 'GET', path: '/', output: z.string() } })`,
          `import { defineContract, type ContractDef } from 'stitchkit'
const open = defineContract({ prefix: 'notes' }, { list: { method: 'GET', path: '/', desc: 'List' } })
const scoped = defineContract({ prefix: 'notes', scope: 'user' }, { list: { method: 'GET', path: '/', desc: 'List' } })
const publicScope: ContractDef<typeof open.endpoints, 'public'> = open
const userScope: ContractDef<typeof scoped.endpoints, 'user'> = scoped
// @ts-expect-error the inferred scope is the literal, not any string
const wrongScope: ContractDef<typeof scoped.endpoints, 'admin'> = scoped
export { publicScope, userScope, wrongScope }`,
        ],
        'contract_desc',
      );
      for (const diagnostics of [unscoped, scoped]) {
        // Which union member TypeScript elaborates varies; every one of them names `desc` as missing.
        expect(diagnostics?.join('\n')).toMatch(/missing[^\n]*\bdesc\b/u);
        expect(diagnostics?.join('\n')).not.toContain("'scope'");
      }
      expect(valid).toEqual([]);
    },
    TYPECHECK_TIMEOUT_MS,
  );
});
