import { expect, test } from 'bun:test';
import { z } from 'zod';
import { createCli } from '../src/entrypoints/cli';
import { defineContract } from '../src/entrypoints/contract';
import { implement } from '../src/entrypoints/server';

const Who = z.object({ name: z.string().describe('Whom to greet') }).meta({ id: 'Who' });
const contract = defineContract(
  { prefix: 'demo' },
  {
    greet: {
      method: 'POST',
      path: '/greet',
      desc: 'Greet',
      expose: ['CLI'],
      tool: { name: 'demo_greet' },
      input: Who,
      output: z.string(),
    },
    both: {
      method: 'POST',
      path: '/both',
      desc: 'Greet and ask',
      expose: ['CLI'],
      tool: { name: 'demo_both' },
      input: Who.and(z.object({ question: z.string() })),
      output: z.string(),
    },
  },
);

async function cli(argv: string[]) {
  let out = '';
  let code: number | undefined;
  await createCli({
    name: 'demo',
    version: '1.0.0',
    services: [
      implement(contract, {
        greet: ({ input }) => `hello ${input.name}`,
        both: ({ input }) => `${input.name}: ${input.question}`,
      }),
    ],
    access: { open: 'local-operator' },
    argv,
    stdout: (text) => {
      out += text;
    },
    stderr: (text) => {
      out += text;
    },
    exit: (status) => {
      code = status;
    },
  });
  return { out, code };
}

test('help lists the flags of an input whose schema has an id, and they are read', async () => {
  expect((await cli(['demo_greet', '--help'])).out).toContain('--name');
  const both = (await cli(['demo_both', '--help'])).out;
  expect(both).toContain('--name');
  expect(both).toContain('--question');
  expect((await cli(['demo_greet', '--name', 'Ada'])).out).toContain('hello Ada');
});
