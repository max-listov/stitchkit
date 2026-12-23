import { z } from 'zod';
import { defineContract, defineErrors } from '../../../src/entrypoints/contract';
import { liveFeedStream } from '../../../src/entrypoints/live';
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
      other: {
        method: 'GET',
        path: '/other',
        desc: 'Excluded operation',
        output: z.string(),
      },
    },
  );
}

const busy = defineErrors({
  SESSION_BUSY: { status: 409, message: 'The session is busy', retryable: true },
});

const target = z.object({
  kind: z.literal('managed'),
  machine: z.string(),
  session: z.string(),
});
const agent = z.enum(['claude', 'codex', 'none', 'open-code']);
const session = z.object({
  target,
  agent,
  self: z.string(),
  default: z.boolean(),
  'exit-code': z.number().int().nullable(),
  label: z.string().optional(),
  parent: target.nullable().optional(),
});
const options = z.discriminatedUnion('runtime', [
  z.object({ runtime: z.literal('claude'), effort: z.string().optional() }),
  z.object({ runtime: z.literal('codex'), mode: z.enum(['default', 'plan']) }),
]);
const probe = z.union([
  z.object({ action: z.literal('probed'), ok: z.literal(true) }),
  z.object({ action: z.literal('probed'), ok: z.literal(false), error: z.string() }),
  z.object({ action: z.literal('skipped'), why: z.string() }),
]);
const event = z.discriminatedUnion('event', [
  z.object({ event: z.literal('session'), session }),
  z.object({ event: z.literal('gone'), target }),
]);

/** Names Swift, Codable or the generated code already use. */
const awkward = z.object({
  self: z.string(),
  init: z.string(),
  Type: z.string(),
  hash: z.string(),
  hashValue: z.string(),
  encode: z.string(),
  description: z.string(),
  fields: z.string().optional(),
  decoder: z.string().nullable(),
  encoder: z.string(),
  container: z.string(),
  CodingKeys: z.string(),
  'a-b': z.string(),
  a_b: z.string(),
  '1st': z.string(),
  in: z.string(),
  Data: z.object({ String: z.string() }),
  error: z.object({
    Error: z.enum([
      'none',
      'default',
      '',
      'a-b',
      'a_b',
      'unrecognized',
      'rawValue',
      'all cases',
      '"\\(x)',
    ]),
  }),
});

/** Every shape a contract may take in Swift, on a server the checks talk to. */
export const control = defineContract(
  { prefix: 'control' },
  {
    'session.list': {
      method: 'POST',
      path: '/sessions',
      desc: 'List sessions',
      input: z.object({}),
      output: z.object({
        protocol: z.literal(1),
        sessions: z.array(session),
        totals: z.record(z.string(), z.number()),
        outcomes: z.array(probe),
        value: z.union([z.string(), z.number(), z.array(z.string())]),
        extra: z.unknown(),
      }),
    },
    'session.send': {
      method: 'POST',
      path: '/sessions/:machine/send',
      desc: 'Send to a session',
      params: z.object({ machine: z.string() }),
      input: z.object({
        target,
        authorization: z.string().nullable(),
        note: z.string().nullable().optional(),
        options: options.optional(),
        answers: z.record(z.string(), z.array(z.string())).optional(),
        urgent: z.boolean().default(false),
      }),
      output: z.object({
        accepted: z.literal(true),
        received: z.unknown(),
        options: options.nullable(),
      }),
    },
    fail: {
      method: 'POST',
      path: '/fail',
      desc: 'Answer as told',
      input: z.object({ how: z.string() }),
      output: z.object({ sessions: z.array(session) }),
      timeout: 1500,
      refuses: [busy.errors.SESSION_BUSY],
    },
    literals: {
      method: 'POST',
      path: '/literals',
      desc: 'Answer literals wherever they can stand',
      input: z.object({ how: z.string() }),
      output: z.object({
        list: z.array(z.literal('on')),
        map: z.record(z.string(), z.literal(1).nullable()),
        choice: z.union([z.literal('auto'), z.number()]),
        maybe: z.array(z.literal(true)).nullable().optional(),
      }),
    },
    yes: {
      method: 'POST',
      path: '/yes',
      desc: 'Say yes',
      input: z.object({ how: z.string() }),
      output: z.literal(true),
    },
    marks: {
      method: 'POST',
      path: '/marks',
      desc: 'Variants told apart by a field',
      input: z.object({}),
      output: z.array(
        z.union([
          z.object({ id: z.number(), name: z.string() }),
          z.object({ id: z.number(), url: z.string() }),
        ]),
      ),
    },
    count: {
      method: 'POST',
      path: '/count',
      desc: 'Count, once',
      input: z.object({}),
      output: z.number().int(),
    },
    peek: {
      method: 'POST',
      path: '/peek',
      desc: 'Count, repeatable',
      idempotent: true,
      input: z.object({}),
      output: z.number().int(),
      timeout: 5000,
    },
    ticks: {
      method: 'GET',
      path: '/ticks',
      desc: 'One word',
      stream: { item: z.literal('tick') },
    },
    bulk: {
      method: 'GET',
      path: '/bulk',
      desc: 'More than anyone reads',
      stream: { item: z.string() },
    },
    confirm: {
      method: 'POST',
      path: '/confirm',
      desc: 'State an effect',
      input: z.strictObject({ acknowledged: z.literal(true), dryRun: z.literal(false) }),
      output: z.object({
        done: z.literal(true),
        again: z.literal(false).nullable().optional(),
      }),
    },
    awkward: {
      method: 'POST',
      path: '/awkward',
      desc: 'Echo',
      input: awkward,
      output: awkward,
    },
    remove: {
      method: 'DELETE',
      path: '/sessions/:id',
      desc: 'No output',
      params: z.object({ id: z.string() }),
    },
    watch: {
      method: 'GET',
      path: '/watch',
      desc: 'Follow every session',
      stream: { item: event, heartbeatMs: 20 },
    },
    lamps: {
      method: 'GET',
      path: '/lamps/:floor',
      desc: 'Every lamp of a floor, and each change',
      params: z.object({ floor: z.string() }),
      stream: liveFeedStream({
        state: z.object({ on: z.record(z.string(), z.boolean()) }),
        change: z.object({ lamp: z.string(), on: z.boolean() }),
        heartbeatMs: 20,
      }),
    },
    'watch.one': {
      method: 'POST',
      path: '/watch',
      desc: 'Follow one session',
      input: z.object({ target, how: z.string() }),
      stream: { item: event, heartbeatMs: 20 },
    },
  },
);

export const selection = {
  services: {
    items: {
      contract: exampleContract(),
      operations: ['update', 'read'],
      projections: { read: ['title'] },
    },
    control: { contract: control },
  },
  types: { SessionAddress: target },
  events: { state },
  unixSocket: true,
  ownerCheck: true,
};

if (import.meta.main) {
  const [directory = '.'] = process.argv.slice(2);
  for (const [name, source] of Object.entries(generateSwiftSDK(selection)))
    await Bun.write(`${directory}/${name}`, source);
}
