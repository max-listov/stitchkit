import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { defineContract } from '../src/entrypoints/contract';
import { createScopedImplement } from '../src/server/implement';
import {
  createScopedImplementRegistry,
  implementRegistry,
} from '../src/server/implement-registry';

const output = z.object({ ok: z.boolean() });

const posts = defineContract(
  { prefix: 'posts', scope: 'user' },
  {
    list: { method: 'GET', path: '/', desc: 'List posts', output },
    purge: {
      method: 'DELETE',
      path: '/all',
      desc: 'Purge posts',
      scope: 'admin',
      output,
    },
  },
);

const health = defineContract(
  { prefix: 'health' },
  { read: { method: 'GET', path: '/', desc: 'Read health', output } },
);

const registry = { posts, health };

const implementAll = createScopedImplementRegistry<{
  public: object;
  user: { userId: string };
  admin: { userId: string; isAdmin: boolean };
}>();

describe('createScopedImplementRegistry', () => {
  test('binds every contract and keeps each endpoint effective scope', () => {
    const services = implementAll(registry, {
      posts: {
        list: (ctx) => ({ ok: ctx.userId.length > 0 }),
        purge: (ctx) => ({ ok: ctx.isAdmin }),
      },
      health: { read: () => ({ ok: true }) },
    });

    expect(services.map((service) => service.prefix)).toEqual(['posts', 'health']);
    expect(services[0]?.methods.list?.scope).toBe('user');
    expect(services[0]?.methods.purge?.scope).toBe('admin');
    expect(services[1]?.methods.read?.scope).toBe('public');
  });

  test('keeps the registry mismatch checks of implementRegistry', () => {
    expect(() =>
      Reflect.apply(implementAll, undefined, [registry, { posts: {} }]),
    ).toThrow(
      '[stitchkit] implementRegistry: registry mismatch (missing: health; extra: none)',
    );
  });

  test('keeps the per-contract endpoint mismatch check', () => {
    expect(() =>
      Reflect.apply(implementAll, undefined, [
        registry,
        { posts: { list: () => ({ ok: true }) }, health: { read: () => ({ ok: true }) } },
      ]),
    ).toThrow(
      '[stitchkit] implementRegistry: handlers for "posts" mismatch (missing: purge; extra: none)',
    );
  });
});

describe('createScopedImplement().stream', () => {
  const media = defineContract(
    { prefix: 'media', scope: 'user' },
    {
      upload: {
        method: 'POST',
        path: '/',
        desc: 'Stream media',
        scope: 'admin',
        output: z.object({ stored: z.string(), by: z.string() }),
        multipart: {
          delivery: 'stream' as const,
          files: { file: { contentTypes: ['text/plain'] } },
        },
      },
    },
  );

  const implementFor = createScopedImplement<{
    public: object;
    user: { userId: string };
    admin: { userId: string; isAdmin: boolean };
  }>();

  test('builds a streaming implementation whose handler reads the scope context', async () => {
    const service = implementFor(media, {
      upload: implementFor.stream('admin', media.endpoints.upload, {
        files: {
          file: async ({ stream }) => ({
            value: await new Response(stream).text(),
            cleanup: () => undefined,
          }),
        },
        handler: ({ files, userId }) => ({ stored: files.file, by: userId }),
      }),
    });

    expect(service.methods.upload?.scope).toBe('admin');

    const result = await service.methods.upload?.handler({
      params: undefined,
      input: undefined,
      source: 'http',
      userId: 'u1',
      files: { file: 'payload' },
    });

    expect(result).toEqual({ stored: 'payload', by: 'u1' });
  });

  test('still rejects receivers that do not match the declared file fields', () => {
    expect(() =>
      Reflect.apply(implementFor.stream, undefined, [
        'admin',
        media.endpoints.upload,
        { files: {}, handler: () => ({ stored: '', by: '' }) },
      ]),
    ).toThrow('Streaming multipart receivers must exactly match declared file fields');
  });
});

describe('keyed registry results', () => {
  test('byKey addresses the same service objects the array mounts', () => {
    const services = implementAll(registry, {
      posts: {
        list: (ctx) => ({ ok: ctx.userId.length > 0 }),
        purge: (ctx) => ({ ok: ctx.isAdmin }),
      },
      health: { read: () => ({ ok: true }) },
    });

    const [first, second] = services;
    if (!first || !second) throw new Error('expected two services');
    expect(services.byKey.posts).toBe(first);
    expect(services.byKey.health).toBe(second);
    // The filtering use case: pick services by their load-bearing keys.
    const allowed = [services.byKey.health];
    expect(allowed.map((service) => service.prefix)).toEqual(['health']);
  });

  test('implementRegistry carries the same keyed shape', () => {
    const plain = implementRegistry(
      { health },
      { health: { read: () => ({ ok: true }) } },
    );
    expect(plain.byKey.health?.prefix).toBe('health');
    expect(plain).toHaveLength(1);
  });

  test('byKey is invisible to array enumeration — a real consumer iterates with Object.values', () => {
    const services = implementRegistry(
      { health },
      { health: { read: () => ({ ok: true }) } },
    );
    // A consumer migrating from a hand-written record does exactly this; a
    // phantom extra entry here would be a silent tool-surface leak.
    const [only] = services;
    if (!only) throw new Error('expected one service');
    expect(Object.values(services)).toHaveLength(1);
    expect(Object.keys(services)).toEqual(['0']);
    const spread: Record<string, unknown> = { ...services };
    expect(spread).toEqual({ '0': only });
    expect(JSON.parse(JSON.stringify(services))).toHaveLength(1);
  });
});

describe('declare — handlers without binding', () => {
  const implementFor = createScopedImplement<{
    public: object;
    user: { userId: string };
    admin: { userId: string; isAdmin: boolean };
  }>();
  const media = defineContract(
    { prefix: 'media-declare', scope: 'user' },
    {
      upload: {
        method: 'POST',
        path: '/',
        desc: 'Stream media',
        scope: 'admin',
        output: z.object({ stored: z.string(), by: z.string() }),
        multipart: {
          delivery: 'stream' as const,
          files: { file: { contentTypes: ['text/plain'] } },
        },
      },
    },
  );

  test('a declared handler object binds to the same services as inline handlers', () => {
    const declared = implementFor.declare(media)({
      upload: implementFor.stream('admin', media.endpoints.upload, {
        files: {
          file: async ({ stream }) => ({
            value: await new Response(stream).text(),
            cleanup: () => undefined,
          }),
        },
        handler: ({ files, userId }) => ({ stored: files.file, by: userId }),
      }),
    });

    const viaRegistry = implementAll({ media }, { media: declared });
    const direct = implementFor(media, declared);

    expect(viaRegistry.byKey.media?.prefix).toBe('media-declare');
    expect(Object.keys(viaRegistry.byKey.media?.methods ?? {})).toEqual(
      Object.keys(direct.methods),
    );
    expect(viaRegistry.byKey.media?.methods.upload?.scope).toBe('admin');
  });
});

describe('shared prefix across scopes', () => {
  const output = z.object({ ok: z.boolean() });
  const activityProject = defineContract(
    { prefix: 'activity', scope: 'user' },
    { list: { method: 'GET', path: '/', desc: 'List activity', output } },
  );
  const activityAdmin = defineContract(
    { prefix: 'activity', scope: 'admin' },
    { purgeAll: { method: 'DELETE', path: '/all', desc: 'Purge activity', output } },
  );

  test('the same prefix under two scopes is a legal registry, both reachable by key', () => {
    const services = implementAll(
      { activity: activityProject, activityAdmin },
      {
        activity: { list: (ctx) => ({ ok: ctx.userId.length > 0 }) },
        activityAdmin: { purgeAll: (ctx) => ({ ok: ctx.isAdmin }) },
      },
    );

    expect(services).toHaveLength(2);
    expect(services.byKey.activity?.scope).toBe('user');
    expect(services.byKey.activityAdmin?.scope).toBe('admin');
    expect(services.byKey.activity?.prefix).toBe('activity');
    expect(services.byKey.activityAdmin?.prefix).toBe('activity');
  });

  test('the same prefix in the SAME scope still fails first, naming the scope', () => {
    const twin = defineContract(
      { prefix: 'activity', scope: 'user' },
      { read: { method: 'GET', path: '/one', desc: 'Read one', output } },
    );
    expect(() =>
      Reflect.apply(implementAll, undefined, [
        { activity: activityProject, twin },
        {
          activity: { list: () => ({ ok: true }) },
          twin: { read: () => ({ ok: true }) },
        },
      ]),
    ).toThrow(
      '[stitchkit] implementRegistry: duplicate contract prefix "activity" in scope "user" at "activity" and "twin"',
    );
  });
});
