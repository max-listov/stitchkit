/** A program of the steps tests, run as its own process: what it says is what its caller asked. */
import { z } from 'zod';
import { createCli, defineCliCommand } from '../src/entrypoints/cli';

const total = defineCliCommand({
  name: 'total',
  description: 'How many there are',
  input: z.object({ shop: z.string(), key: z.string().optional() }),
  output: z.object({ total: z.number(), link: z.string() }),
  effect: 'read',
  shown: { place: '{input.shop}', main: '{output.total}' },
  handler: ({ input }) => ({
    total: input.shop.length,
    link: `https://files.example.com/report?signature=${input.key ?? 'signed-by-nobody'}`,
  }),
});

const leave = defineCliCommand({
  name: 'leave',
  description: 'Ends the process itself',
  input: z.object({ code: z.number().int() }),
  handler: ({ input }) => process.exit(input.code),
});

const broken = defineCliCommand({
  name: 'broken',
  description: 'Breaks',
  input: z.object({}),
  output: z.object({}),
  handler: () => {
    throw new Error('the pipe burst');
  },
});

await createCli({
  name: 'shop-bot',
  title: 'Shop bot',
  version: '1.0.0',
  commands: [total, leave, broken],
});
