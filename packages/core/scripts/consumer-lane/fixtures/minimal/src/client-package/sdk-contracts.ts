import { defineContract } from 'stitchkit/contract';
import { z } from 'zod';

const read = { method: 'POST', path: '/read', desc: 'Read', output: z.string() } as const;
export const registry = {
  account: defineContract(
    { prefix: 'account', scope: 'account' },
    {
      grants: { ...read, input: z.object({ limit: z.number().default(2) }) },
      empty: { ...read, path: '/empty', input: z.strictObject({}) },
      hidden: { ...read, path: '/hidden', expose: ['CLI'] },
    },
  ),
  admin: defineContract(
    { prefix: 'admin', scope: 'admin' },
    {
      grants: { ...read, input: z.object({ id: z.number() }), output: z.number() },
      run: {
        ...read,
        path: '/run',
        input: z.object({ value: z.string().transform((value) => value.length) }),
      },
      list: { ...read, path: '/list', input: z.array(z.string()) },
      ping: { ...read, path: '/ping' },
      lookup: {
        ...read,
        path: '/lookup',
        input: z.union([z.object({ id: z.string() }), z.object({ slug: z.string() })]),
      },
      search: {
        ...read,
        path: '/search',
        input: z.object({ query: z.string() }).optional(),
      },
    },
  ),
};
