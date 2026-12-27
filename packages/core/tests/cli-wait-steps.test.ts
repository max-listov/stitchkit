/** The step of a command with `--wait`: it is named by what was asked and ends with what was waited for. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { ToolShown } from '../src/contract/tool-shown';
import { createCli } from '../src/entrypoints/cli';
import { defineContract } from '../src/entrypoints/contract';
import { createImplement } from '../src/server/implement';
import { shaped } from './support/narrow';
import { listenToSteps } from './support/steps-listener';

const Job = z.object({ id: z.string(), status: z.enum(['QUEUED', 'DONE', 'BROKEN']) });
const Waited = z.object({
  job: Job,
  files: z.array(z.object({ type: z.enum(['IMAGE', 'VIDEO', 'TEXT']), url: z.string() })),
});

let directory: string;
let steps: string;
let restore: () => void;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'wait-steps-'));
  steps = join(directory, 'steps.jsonl');
  restore = listenToSteps(steps);
});
afterEach(() => {
  restore();
  rmSync(directory, { recursive: true, force: true });
});

const WORDS = { QUEUED: 'Working', DONE: 'Ready', BROKEN: 'Broken' };
const waitShown: ToolShown = {
  name: 'Wait for a picture',
  place: 'job {input.id}',
  main: { of: '{output.job.status}', words: WORDS },
  result: {
    kind: 'media',
    type: {
      of: '{output.files.0.type}',
      words: { IMAGE: 'image', VIDEO: 'video', TEXT: null },
    },
    url: '{output.files.0.url}',
  },
};

/** Draws with `--wait`; the job is asked about until it has a state other than `QUEUED`. */
async function draw(
  states: readonly z.output<typeof Job>['status'][],
  { shown = waitShown, timeout }: { shown?: ToolShown | null; timeout?: string } = {},
) {
  const contract = defineContract(
    { prefix: 'pictures', scope: 'public' },
    {
      draw: {
        method: 'POST',
        path: '/',
        desc: 'Draw a picture',
        expose: ['CLI'],
        input: z.object({ prompt: z.string() }),
        output: Job,
        tool: {
          name: 'draw',
          shown: {
            name: 'Draw a picture',
            main: { of: '{output.status}', words: WORDS },
          },
        },
      },
      wait: {
        method: 'GET',
        path: '/:id/wait',
        desc: 'Wait for a picture',
        expose: ['CLI'],
        params: z.object({ id: z.string() }),
        output: Waited,
        tool: { name: 'wait', ...(shown && { shown }) },
      },
    },
  );
  const [first = 'DONE', ...rest] = states;
  const service = createImplement()(contract, {
    draw: () => ({ id: '17', status: first }),
    wait: () => ({
      job: { id: '17', status: rest.shift() ?? 'QUEUED' },
      files: [{ type: 'IMAGE' as const, url: 'https://pictures.example/17.png' }],
    }),
  });
  const Status = z
    .union([Job, Waited])
    .transform((one) => ('job' in one ? one.job : one));
  await createCli({
    name: 'studio',
    version: '1.0.0',
    services: [service],
    access: { open: 'local-operator' },
    argv: [
      'draw',
      '--prompt',
      'a gecko',
      '--wait',
      ...(timeout === undefined ? [] : ['--wait-timeout', timeout]),
    ],
    commandSettings: {
      draw: {
        wait: {
          tool: 'wait',
          poll: (result) => ({ id: Status.parse(result).id }),
          done: (result) => Status.parse(result).status === 'DONE',
          failed: (result) => Status.parse(result).status === 'BROKEN',
          backoff: [0.001],
        },
      },
    },
    stdout: () => undefined,
    stderr: () => undefined,
    exit: () => undefined,
  });
  const Line = z.looseObject({ state: z.string() });
  return readFileSync(steps, 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => shaped(JSON.parse(line), Line));
}

test('the end is told by the description of the command that waited', async () => {
  const lines = await draw(['QUEUED', 'QUEUED', 'DONE']);
  expect(lines).toHaveLength(2);
  expect(lines[0]).toMatchObject({ operation: 'draw', name: 'Draw a picture' });
  expect(lines[1]).toMatchObject({
    state: 'succeeded',
    place: 'job 17',
    main: 'Ready',
    result: { kind: 'media', type: 'image', url: 'https://pictures.example/17.png' },
  });
  expect(lines[1]).not.toHaveProperty('name');
});

test('work that was ready at once is told by the command itself', async () => {
  const [, end] = await draw(['DONE']);
  expect(end).toMatchObject({ state: 'succeeded', main: 'Ready' });
  expect(end).not.toHaveProperty('place');
});

test('work that broke, or did not end in time, keeps what was seen last', async () => {
  const broken = await draw(['QUEUED', 'BROKEN']);
  expect(broken.at(-1)).toMatchObject({
    state: 'failed',
    code: 'WAIT_FAILED',
    main: 'Broken',
  });
  const late = await draw(['QUEUED'], { timeout: '1' });
  expect(late.at(-1)).toMatchObject({
    state: 'failed',
    code: 'TIMEOUT',
    main: 'Working',
  });
});

test('a command that waited without a description leaves the one of the first', async () => {
  const [, end] = await draw(['QUEUED', 'DONE'], { shown: null });
  expect(end).toMatchObject({ state: 'succeeded' });
  expect(end).not.toHaveProperty('main');
  expect(end).not.toHaveProperty('place');
});
