import { createContractFactory } from 'stitchkit/contract';
import { liveFeedStream } from 'stitchkit/live';
import { z } from 'zod';

/** What one program may do. The owner is asked only when a new policy allows more. */
export const PolicySchema = z.object({
  control: z.boolean().describe('May switch things, not only look'),
});
export type Policy = z.infer<typeof PolicySchema>;

/** The product: replace the switches with what your service holds. */
export const StateSchema = z.object({
  switches: z.record(z.string(), z.boolean()),
});
export type State = z.infer<typeof StateSchema>;

export const ChangeSchema = z.object({ name: z.string(), on: z.boolean() });
export type Change = z.infer<typeof ChangeSchema>;

const NameSchema = z.string().min(1).max(64).describe('The name of the switch');

const ConnectSchema = z.object({
  name: z.string().min(1).max(120),
  policy: PolicySchema.optional(),
});
const ConnectedSchema = z.object({
  key: z.string(),
  waitsForOwner: z
    .boolean()
    .describe('A wider policy was asked for and is not given yet'),
});
const MeSchema = z.object({ id: z.string(), name: z.string(), policy: PolicySchema });
const AskedSchema = z.object({ waitsForOwner: z.boolean() });
const SetSchema = ChangeSchema.extend({
  name: NameSchema,
  requestId: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe('Send the same ID to repeat a command safely; it runs once'),
});

const { defineContract } = createContractFactory<'public'>().configure({
  toolExposure: { default: ['HTTP'] },
});

/** Every surface: programs, agents and the command line. */
const everywhere = ['HTTP', 'MCP', 'AGENT', 'CLI'] as const;

/** What programs call, over `service.sock`. */
export const serviceContract = defineContract(
  { prefix: 'service', scope: 'public' },
  {
    connect: {
      method: 'POST',
      path: '/connect',
      desc: 'Become a client and get a key',
      input: ConnectSchema,
      output: ConnectedSchema,
    },
    me: {
      method: 'GET',
      path: '/me',
      desc: 'Show which client this program is and what it may do',
      expose: everywhere,
      tool: { name: 'who_am_i' },
      output: MeSchema,
    },
    ask: {
      method: 'POST',
      path: '/ask',
      desc: 'Ask the owner for another policy',
      expose: everywhere,
      tool: { name: 'ask_owner' },
      input: PolicySchema,
      output: AskedSchema,
    },
    list: {
      method: 'GET',
      path: '/switches',
      desc: 'List every switch and whether it is on',
      expose: everywhere,
      tool: { name: 'list_switches' },
      output: StateSchema,
    },
    set: {
      method: 'POST',
      path: '/switches',
      desc: 'Turn a switch on or off',
      expose: everywhere,
      tool: { name: 'set_switch' },
      input: SetSchema,
      output: ChangeSchema,
    },
    watch: {
      method: 'GET',
      path: '/switches/live',
      desc: 'Follow the switches: the state, then every change',
      expose: ['HTTP', 'CLI'],
      stream: liveFeedStream({ state: StateSchema, change: ChangeSchema }),
    },
  },
);
