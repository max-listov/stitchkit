import { z } from 'zod';
import { defineContract } from '../../../src/entrypoints/contract';
import { defineSnapshot } from '../../../src/entrypoints/realtime';
import { generateSwiftSDK } from '../../../src/entrypoints/server';

export const state = defineSnapshot(
  '/updates/state',
  z.object({
    mode: z.enum(['ready', 'busy']),
    note: z.string().nullable(),
    items: z.array(z.object({ id: z.number().int() })),
    label: z.string().optional(),
    extra: z.string().nullable().optional(),
  }),
  4096,
);

export function exampleContract(path = '/:id') {
  return defineContract(
    { prefix: 'items' },
    {
      read: {
        method: 'GET',
        path,
        desc: 'Read one item',
        params: z.object({ id: z.string() }),
        input: z.object({ label: z.string(), tags: z.array(z.string()).optional() }),
        output: z.object({ title: z.string(), internal: z.boolean() }),
      },
      update: {
        method: 'PATCH',
        path: '/:id',
        desc: 'Change an item',
        params: z.object({ id: z.string() }),
        input: z.object({ title: z.string(), note: z.string().optional() }),
        output: z.object({ ok: z.boolean() }),
      },
      other: { method: 'GET', path: '/other', desc: 'Excluded operation', output: z.string() },
    },
  );
}

export const selection = {
  operations: ['update', 'read'],
  projections: { read: ['title'] },
  events: { state },
};

if (import.meta.main) {
  process.stdout.write(generateSwiftSDK(exampleContract(), selection));
}
