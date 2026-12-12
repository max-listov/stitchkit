import { createContractFactory } from 'stitchkit/contract';
import { createJsonPostClients, type JsonPostAdapter } from 'stitchkit/http';
import { z } from 'zod';

const { defineContract } = createContractFactory<'account'>().configure({
  toolExposure: { default: ['HTTP'] },
});
const meta = { prefix: '', scope: 'account' } as const;
const account = defineContract(meta, {
  page: {
    method: 'POST',
    path: '/page',
    desc: 'Page',
    input: z.strictObject({ limit: z.number().default(20) }),
    output: z.string(),
  },
  item: {
    method: 'POST',
    path: '/item',
    desc: 'Item',
    input: z.strictObject({ id: z.string() }),
    output: z.number(),
  },
});
const registry = { account };
const checked: JsonPostAdapter<typeof registry> = async (op) => {
  const prepared = await op.prepare();
  if (!prepared.success) {
    // @ts-expect-error a refusal cannot send
    prepared.call();
    throw prepared.error;
  }
  // @ts-expect-error the bound invocation accepts no replacement, even a valid item
  prepared.call({ id: 'foreign' });
  // @ts-expect-error an item alone is not valid input for every method
  op.call({ id: 'foreign' });
  return prepared.call();
};
const sdk = createJsonPostClients(
  registry,
  { baseUrl: 'https://service.test' },
  { account: {} },
  checked,
);
const signal = AbortSignal.abort();
const page: Promise<string> = sdk.account.page({}, { signal });
const item: Promise<number> = sdk.account.item({ id: 'id' }, { signal });
// @ts-expect-error no swapping an item and a page
sdk.account.page({ id: 'id' });
// @ts-expect-error the page result is not a number
const wrong: Promise<number> = sdk.account.page();

const transformed = z.object({ id: z.string().transform((id) => id.length) });
const transforms = defineContract(meta, {
  length: {
    method: 'POST',
    path: '/length',
    desc: 'Length',
    input: transformed,
    output: z.number(),
  },
  chosen: {
    method: 'POST',
    path: '/chosen',
    desc: 'Chosen',
    input: signal.aborted ? transformed : z.object({ id: z.number() }),
    output: z.number(),
  },
  variant: {
    method: 'POST',
    path: '/variant',
    desc: 'Variant',
    input: z.object({ id: z.string() }).transform((x) => (x.id ? x : 0)),
    output: z.number(),
  },
});
const mixed = { account: [account, transforms] } as const;
const selective: JsonPostAdapter<typeof mixed> = async (op) => {
  // @ts-expect-error a registry with an incompatible transform must first narrow the operation
  await op.prepare();
  if (op.name === 'length') {
    // @ts-expect-error the output has a numeric id, the server expects a string
    await op.prepare();
    // @ts-expect-error passing the method as a callback cannot erase the restriction
    const _unsafe: () => Promise<unknown> = op.prepare;
    return op.call();
  }
  if (op.name === 'chosen') {
    // @ts-expect-error a different schema accepting the numeric id cannot make the active one safe
    await op.prepare();
    return op.call();
  }
  if (op.name === 'variant') {
    // @ts-expect-error a single incompatible output branch also rules out preparation
    await op.prepare();
    return op.call();
  }
  const prepared = await op.prepare();
  if (!prepared.success) throw prepared.error;
  return prepared.call();
};

export { checked, item, page, selective, wrong };
