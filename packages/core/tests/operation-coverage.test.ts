import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { defineContract } from '../src/entrypoints';
import { liveFeedStream } from '../src/entrypoints/live';
import { generateSwiftSDK } from '../src/entrypoints/server';
import { checkOperationCoverage } from '../src/entrypoints/testing';

const State = z.object({ on: z.boolean() });
const home = defineContract(
  { prefix: 'home' },
  {
    set: {
      method: 'POST',
      path: '/set',
      desc: 'Set',
      expose: ['HTTP', 'CLI'],
      input: State,
      output: State,
    },
    default: { method: 'GET', path: '/default', desc: 'Default', output: State },
    settle: { method: 'POST', path: '/settle', desc: 'Settle', output: State },
    watch: {
      method: 'GET',
      path: '/watch',
      desc: 'Watch',
      stream: liveFeedStream({ state: State, change: State }),
    },
  },
);
const contracts = { home };

describe('checkOperationCoverage', () => {
  test('an app that does not call an operation is found out', () => {
    const sources = [
      'let view = try await client.home.set(input: .init(on: true))\n// client.home.settle()',
      'for try await live in client.home\n    .followWatch(apply: { $0 = $1 }) {}',
      '/* client.home.default() */ func settle() { home.settled(1) }',
    ];
    expect(checkOperationCoverage({ contracts, by: { sources } })).toEqual({
      missing: ['home.default', 'home.settle'],
      stale: [],
    });
  });

  test('knows the calls as the generated Swift client names them', () => {
    const [service = ''] = Object.entries(
      generateSwiftSDK({ services: { home: { contract: home } } }),
    )
      .filter(([name]) => name.endsWith('Service.swift'))
      .map(([, source]) => source);
    const calls = [...service.matchAll(/func (`?\w+`?)\(/g)].map(
      ([, name]) => `client.home.${name}(`,
    );
    expect(calls.length).toBeGreaterThanOrEqual(5);
    const by = { sources: calls };
    expect(checkOperationCoverage({ contracts, by }).missing).toEqual([]);
  });

  test('a command line has what the contract exposes there', () => {
    expect(checkOperationCoverage({ contracts, by: { surface: 'CLI' } }).missing).toEqual(
      ['home.default', 'home.settle', 'home.watch'],
    );
    expect(
      checkOperationCoverage({ contracts, by: { surface: 'HTTP' } }).missing,
    ).toEqual([]);
  });

  test('an exception that is not needed any more is stale', () => {
    const exceptions = {
      'home.settle': 'the owner does it in the terminal',
      'home.set': 'was not there once',
      'home.gone': 'an operation that was removed',
    };
    const by = {
      sources: ['client.home.set(', 'client.home.default(', 'client.home.watch('],
    };
    expect(checkOperationCoverage({ contracts, by, exceptions })).toEqual({
      missing: [],
      stale: ['home.set', 'home.gone'],
    });
  });
});
