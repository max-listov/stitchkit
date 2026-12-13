import { defineContract, defineErrors } from 'stitchkit/contract';
import { z } from 'zod';

export const { errors } = defineErrors({
  ITEM_MISSING: { status: 404 },
  OVERLOADED: { status: 503 },
  SOURCE_FAILED: { status: 502 },
});

const key = z.object({ locale: z.enum(['en', 'fr']), id: z.string() });
export const catalog = defineContract(
  { prefix: 'catalog' },
  {
    read: {
      method: 'GET',
      path: '/:locale/:id',
      desc: 'Read one localized item',
      params: key,
      output: key.extend({ reader: z.string(), trace: z.string() }),
      refuses: [errors.ITEM_MISSING, errors.OVERLOADED, errors.SOURCE_FAILED],
    },
  },
);
