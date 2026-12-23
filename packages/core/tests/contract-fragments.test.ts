import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  composeEndpoints,
  createClient,
  createContractFactory,
  createHttpClient,
  defineContract,
  defineEndpoints,
  defineErrors,
  withToolView,
} from '../src/entrypoints';
import {
  createHandler,
  createScopedImplement,
  implement,
} from '../src/entrypoints/server';

const appErrors = defineErrors({
  DOC_LOCKED: { status: 423, message: 'Document is locked' },
});

describe('defineEndpoints and composeEndpoints', () => {
  test('composes endpoint fragments across modules with identical client and handler types', async () => {
    const readFragment = defineEndpoints({
      get: withToolView(
        {
          method: 'GET',
          path: '/:id',
          desc: 'Read a document',
          params: z.object({ id: z.string() }),
          output: z.object({ id: z.string(), title: z.string(), secret: z.string() }),
        },
        {
          output: z.object({ id: z.string(), title: z.string() }),
          project: (full) => ({ id: full.id, title: full.title }),
        },
      ),
    });

    const writeFragment = defineEndpoints({
      update: {
        method: 'POST',
        path: '/:id',
        desc: 'Update a document',
        params: z.object({ id: z.string() }),
        input: z.object({ title: z.string() }),
        output: z.object({ id: z.string(), updated: z.literal(true) }),
        refuses: [appErrors.errors.DOC_LOCKED],
      },
    });

    const docsContract = defineContract(
      { prefix: 'docs' },
      composeEndpoints(readFragment, writeFragment),
    );

    const service = implement(docsContract, {
      get: ({ params }) => ({ id: params.id, title: 'Spec', secret: 'hidden' }),
      update: ({ params, input }) => {
        if (input.title === 'locked') throw appErrors.errors.DOC_LOCKED();
        return { id: params.id, updated: true as const };
      },
    });

    const handler = createHandler({ services: [service] });
    const http = createHttpClient({
      baseUrl: 'http://test.local',
      fetch: (input, init) =>
        handler(input instanceof Request ? input : new Request(input, init)),
      retry: { limit: 0 },
    });
    const client = createClient(docsContract, http);

    const got = await client.get({ id: 'd1' });
    const title: string = got.title;
    expect(title).toBe('Spec');

    const updated = await client.update({ id: 'd1', title: 'New' });
    const flag: true = updated.updated;
    expect(flag).toBe(true);

    // Refusal helpers preserved on client
    let caught: unknown;
    try {
      await client.update({ id: 'd1', title: 'locked' });
    } catch (err) {
      caught = err;
    }
    expect(client.update.refusal(caught)?.code).toBe('DOC_LOCKED');
  });

  test('scoped factory defineEndpoints checks scope and excess keys at declaration site', () => {
    type Scope = 'public' | 'member' | 'admin';
    const { defineContract: defineAppContract, defineEndpoints: defineAppEndpoints } =
      createContractFactory<Scope>().configure({
        toolExposure: { default: ['HTTP', 'MCP'] },
      });

    const publicFrag = defineAppEndpoints({
      ping: { method: 'GET', path: '/ping', desc: 'Ping', scope: 'public' },
    });
    const adminFrag = defineAppEndpoints({
      purge: { method: 'POST', path: '/purge', desc: 'Purge', scope: 'admin' },
    });

    const contract = defineAppContract(
      { prefix: 'ops', scope: 'member' },
      composeEndpoints(publicFrag, adminFrag),
    );
    const impl = createScopedImplement<{
      public: { reqId: string };
      member: { userId: string };
      admin: { adminId: string };
    }>();
    const svc = impl(contract, {
      ping: ({ reqId }) => {
        expect(typeof reqId).toBe('string');
      },
      purge: ({ adminId }) => {
        expect(typeof adminId).toBe('string');
      },
    });
    expect(Object.keys(svc.methods).sort()).toEqual(['ping', 'purge']);

    // Compile-time checks: typos and invalid scope fail right at fragment declaration
    const _typeErrors = () => {
      defineEndpoints({
        badField: {
          method: 'GET',
          path: '/bad',
          desc: 'Bad',
          // @ts-expect-error — misspelled optional field caught at declaration site
          outptu: z.string(),
        },
      });
      defineAppEndpoints({
        badScope: {
          method: 'GET',
          path: '/bad-scope',
          desc: 'Bad scope',
          // @ts-expect-error — unknown scope caught at fragment declaration site
          scope: 'superadmin',
        },
      });
      const dupA = defineEndpoints({ dup: { method: 'GET', path: '/a', desc: 'A' } });
      const dupB = defineEndpoints({ dup: { method: 'GET', path: '/b', desc: 'B' } });
      // @ts-expect-error — duplicate operation key caught at compile time
      composeEndpoints(dupA, dupB);
    };
    expect(typeof _typeErrors).toBe('function');
  });

  test('runtime edge cases: 0/1/5 fragments, Object.prototype keys allowed when unique, duplicates and prototype keys refused', () => {
    expect(composeEndpoints()).toEqual({});

    const one = defineEndpoints({
      only: { method: 'GET', path: '/only', desc: 'Only' },
    });
    expect(Object.keys(composeEndpoints(one))).toEqual(['only']);

    const five = composeEndpoints(
      defineEndpoints({ a: { method: 'GET', path: '/a', desc: 'A' } }),
      defineEndpoints({ b: { method: 'GET', path: '/b', desc: 'B' } }),
      defineEndpoints({ c: { method: 'GET', path: '/c', desc: 'C' } }),
      defineEndpoints({ toString: { method: 'GET', path: '/s', desc: 'ToString' } }),
      defineEndpoints({ valueOf: { method: 'GET', path: '/v', desc: 'ValueOf' } }),
    );
    expect(Object.keys(five)).toEqual(['a', 'b', 'c', 'toString', 'valueOf']);

    // Runtime duplicate rejection
    expect(() =>
      composeEndpoints(
        // @ts-expect-error not what the type asks for: the test hands over exactly this
        { dup: { method: 'GET', path: '/a', desc: 'A' } },
        { dup: { method: 'GET', path: '/b', desc: 'B' } },
      ),
    ).toThrow('duplicate endpoint name "dup"');

    // Prototype pollution keys and non-object fragments refused
    const protoFrag = JSON.parse('{"__proto__":{"method":"GET","path":"/x","desc":"X"}}');
    expect(() => composeEndpoints(protoFrag)).toThrow(TypeError);
    expect(() =>
      composeEndpoints({
        constructor: { method: 'GET', path: '/c', desc: 'C' },
      }),
    ).toThrow(TypeError);
    expect(() =>
      composeEndpoints({
        prototype: { method: 'GET', path: '/p', desc: 'P' },
      }),
    ).toThrow(TypeError);
    // @ts-expect-error not what the type asks for: the test hands over exactly this
    expect(() => composeEndpoints(null)).toThrow(TypeError);
    // @ts-expect-error not what the type asks for: the test hands over exactly this
    expect(() => composeEndpoints([])).toThrow(TypeError);
  });
});
