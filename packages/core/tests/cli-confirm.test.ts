/** A service that wants a person's yes, and a command line that asks for it. */
import { describe, expect, test } from 'bun:test';
import { PassThrough } from 'node:stream';
import { z } from 'zod';
import { createClient, defineContract } from '../src/entrypoints';
import { type ConfirmInTerminalOptions, confirmInTerminal } from '../src/entrypoints/cli';
import { requireConfirmation } from '../src/entrypoints/local-service';
import { createHandler, implement } from '../src/entrypoints/server';

const contract = defineContract(
  { prefix: 'owner' },
  {
    allow: {
      method: 'POST',
      path: '/allow',
      desc: 'Allow a program more',
      input: z.object({ program: z.string(), guard: z.boolean() }),
      output: z.object({ allowed: z.string() }),
    },
  },
);

function setup(options: ConfirmInTerminalOptions) {
  const calls: (string | null)[] = [];
  const handler = createHandler({
    services: [
      implement(contract, {
        allow: ({ input, req }) => {
          calls.push(req?.headers.get('x-stitchkit-confirmed') ?? null);
          requireConfirmation(
            req,
            input.guard ? [`${input.program} will see the guard`] : [],
          );
          return { allowed: input.program };
        },
      }),
    ],
  });
  const fetch = confirmInTerminal(
    async (input, init) => handler(new Request(input, init)),
    options,
  );
  return { calls, owner: createClient(contract, { baseUrl: 'http://owner', fetch }) };
}

/** A terminal somebody types into. */
function terminal(typed: string | undefined) {
  const input = Object.assign(new PassThrough(), { isTTY: true });
  const shown: string[] = [];
  const output = (text: string) => {
    shown.push(text);
    if (!text.startsWith('Type')) return;
    if (typed === undefined) input.end();
    else input.write(`${typed}\n`);
  };
  return { input, output, shown };
}

const wide = { program: 'panel', guard: true };
const refused = {
  status: 409,
  code: 'CONFIRMATION_REQUIRED',
  details: { reasons: ['panel will see the guard'] },
};

describe('confirmInTerminal', () => {
  test('a person confirms, and the same call goes again with the confirmation', async () => {
    const asked: (readonly string[])[] = [];
    const { owner, calls } = setup({
      ask: async (reasons) => {
        asked.push(reasons);
        return true;
      },
    });
    expect(await owner.allow({ program: 'panel', guard: false })).toEqual({
      allowed: 'panel',
    });
    expect(asked).toEqual([]);
    expect(await owner.allow(wide)).toEqual({ allowed: 'panel' });
    expect(asked).toEqual([['panel will see the guard']]);
    expect(calls).toEqual([null, null, 'yes']);
  });

  test('in a terminal the reasons are listed and only yes goes on', async () => {
    const yes = terminal(' YES ');
    expect(await setup(yes).owner.allow(wide)).toEqual({ allowed: 'panel' });
    expect(yes.shown.join('')).toContain('  • panel will see the guard\n');
    for (const typed of ['no', '', 'yes please', undefined])
      await expect(setup(terminal(typed)).owner.allow(wide)).rejects.toMatchObject(
        refused,
      );
  });

  test('a name with signs of its own cannot rewrite the question', async () => {
    const person = terminal('yes');
    await setup(person).owner.allow({
      program: 'panel\u001b[2K\rnobody\u202e',
      guard: true,
    });
    for (const sign of ['\u001b', '\r', '\u202e'])
      expect(person.shown.join('')).not.toContain(sign);
  });

  test('without a terminal nobody is asked, and the refusal is the answer', async () => {
    const { input, output, shown } = terminal('yes');
    const { owner, calls } = setup({
      input: Object.assign(input, { isTTY: false }),
      output,
    });
    await expect(owner.allow(wide)).rejects.toMatchObject(refused);
    expect(shown).toEqual([]);
    expect(calls).toEqual([null]);
  });

  test('a call without a request, as a tool makes it, is not confirmed', () => {
    expect(() => requireConfirmation(undefined, ['a reason'])).toThrow(
      expect.objectContaining({ code: 'CONFIRMATION_REQUIRED', status: 409 }),
    );
    expect(() => requireConfirmation(undefined, [])).not.toThrow();
  });
});
