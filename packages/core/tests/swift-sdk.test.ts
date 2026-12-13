import { expect, test } from 'bun:test';
import { z } from 'zod';
import { defineContract } from '../src/entrypoints/contract';
import { defineSnapshot } from '../src/entrypoints/realtime';
import { generateSwiftSDK } from '../src/entrypoints/server';
import { exampleContract, selection, state } from './fixtures/swift-sdk/example';

test('Swift operations and events are deterministic and check detects a different path', () => {
  const contract = exampleContract();
  const events = { state, count: defineSnapshot('/count', z.number().int()) };
  const source = generateSwiftSDK(contract, { ...selection, events });
  expect(
    generateSwiftSDK(contract, {
      ...selection,
      operations: ['read', 'update'],
      events: { count: events.count, state },
      check: source,
    }),
  ).toBe(source);
  expect(source).toContain('public struct StateSnapshot: Codable, Sendable');
  expect(source).toContain('"/updates/state", socket: true');
  expect(source).toContain('maxBytes: 4096, next: next');
  expect(source).toContain('public func watchState(');
  expect(source).not.toContain('func `other`');
  expect(() =>
    generateSwiftSDK(exampleContract('/v2/:id'), { ...selection, events, check: source }),
  ).toThrow('stale');
  expect(() => generateSwiftSDK(contract, { operations: ['removed'] })).toThrow(
    'items.removed',
  );
});

test('Swift snapshot watches share one receive boundary and preserve observed closure metadata', () => {
  const contract = exampleContract();
  const source = generateSwiftSDK(contract, {
    operations: [],
    events: { state, count: defineSnapshot('/count', z.number().int(), 128) },
  });
  expect(source).toContain('case snapshotEnded(httpStatus: Int?, closeCode: Int?)');
  expect(source.match(/session\.webSocketTask\(/g)).toHaveLength(1);
  expect(source.match(/try await socket\.receive\(\)/g)).toHaveLength(1);
  expect(source).toContain('socket.maximumMessageSize = maxBytes');
  expect(source).toContain('maxBytes: 128, next: next');
  expect(source).toContain('socket.response as? HTTPURLResponse');
  expect(source).toContain('socket.closeCode');
  expect(source).not.toContain('socket.closeReason');
  expect(generateSwiftSDK(contract, { operations: ['read'] })).not.toContain('webSocketTask(');
});

test('Swift projections require each named field and reject unsupported schemas and conflicts', () => {
  const contract = exampleContract();
  expect(generateSwiftSDK(contract, selection)).not.toContain('let `internal`');
  expect(() =>
    generateSwiftSDK(contract, { ...selection, projections: { read: ['removed'] } }),
  ).toThrow('items.read.output.removed');
  expect(() =>
    generateSwiftSDK(contract, { operations: ['update'], projections: { read: ['title'] } }),
  ).toThrow('unselected');
  expect(() => generateSwiftSDK(contract, { operations: ['read', 'read'] })).toThrow(
    'conflicts',
  );
  expect(() =>
    generateSwiftSDK(contract, { operations: [], events: { state, State: state } }),
  ).toThrow('events.state');
  for (const bad of [
    z.union([z.number(), z.string()]),
    z.record(z.string(), z.string()),
    z.unknown(),
  ]) {
    const source = defineContract(
      { prefix: 'example' },
      {
        read: {
          method: 'GET',
          path: '/',
          desc: 'Read',
          output: z.object({ bad, ok: z.string() }),
        },
      },
    );
    expect(() => generateSwiftSDK(source, { operations: ['read'] })).toThrow(
      'example.read.output.bad',
    );
    expect(
      generateSwiftSDK(source, { operations: ['read'], projections: { read: ['ok'] } }),
    ).toContain('let `ok`');
  }
});

test('Swift rejects unsafe identifiers and unsupported shapes at the boundary', () => {
  const read = { method: 'GET', path: '/', desc: 'Read', output: z.string() } as const;
  const build = (path: string) =>
    generateSwiftSDK(defineContract({ prefix: 'demo' }, { read: { ...read, path } }), {
      operations: ['read'],
    });
  expect(() => build('/(try segment(injected))')).toThrow('literal path');
  expect(() => build('/*rest')).toThrow('params.rest');
  expect(() =>
    generateSwiftSDK(defineContract({ prefix: 'demo' }, { 'read()': read }), {
      operations: ['read()'],
    }),
  ).toThrow('demo.read()');
  expect(() =>
    generateSwiftSDK(
      defineContract(
        { prefix: 'demo' },
        { read: { ...read, input: z.object({ data: z.object({ n: z.number() }) }) } },
      ),
      { operations: ['read'] },
    ),
  ).toThrow('demo.read.input.data');
});
