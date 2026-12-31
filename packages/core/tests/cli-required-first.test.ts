/** `'required-first'` orders bare words the same in `createCli` and in `parseCliArgs`. */
import { expect, test } from 'bun:test';
import { z } from 'zod';
import {
  CliArgumentError,
  createCli,
  defineCliCommand,
  parseCliArgs,
} from '../src/entrypoints/cli';
import { listedInputSchema } from '../src/tools/connections/runtime';

const positionals = 'required-first';
const move = z.object({
  project: z.string().optional(),
  force: z.boolean().optional(),
  site: z.string(),
  depth: z.number().int(),
});
const document: Record<string, unknown> = { ...z.toJSONSchema(move) };

/** What the handler of a program gets for this line. */
async function throughCli(line: readonly string[]): Promise<unknown> {
  let received: unknown;
  let code = -1;
  await createCli({
    name: 'probe',
    version: '1.0.0',
    commands: [
      defineCliCommand({
        name: 'move',
        description: 'Move a site',
        input: move,
        output: z.unknown(),
        handler: ({ input }) => {
          received = input;
          return null;
        },
      }),
    ],
    commandSettings: { move: { positionals } },
    argv: ['move', ...line],
    stdin: async () => null,
    stdout: () => undefined,
    stderr: () => undefined,
    exit: (value) => {
      code = value;
    },
  });
  expect(code).toBe(0);
  return received;
}

test('one line gives the same fields through createCli and through parseCliArgs', async () => {
  // The schema of a command found on a server is restored from its document.
  for (const schema of [move, listedInputSchema(document).read()]) {
    for (const line of [
      ['main', '2'],
      ['main', '2', 'shop', '--force'],
      ['main', '--depth', '2'],
    ]) {
      const { toolArgs } = parseCliArgs(line, schema, { positionals });
      expect<unknown>(toolArgs).toEqual(await throughCli(line));
    }
  }
  expect(await throughCli(['main', '2', 'shop'])).toEqual({
    site: 'main',
    depth: 2,
    project: 'shop',
  });
});

test('a word too many is refused, and a command without input takes none', () => {
  expect(() => parseCliArgs(['a', '1', 'b', 'c'], move, { positionals })).toThrow(
    CliArgumentError,
  );
  expect(() => parseCliArgs(['a'], undefined, { positionals })).toThrow(CliArgumentError);
});
