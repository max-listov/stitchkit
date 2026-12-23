import { createContractFactory } from 'stitchkit/contract';
import { liveFeedStream } from 'stitchkit/live';
import { z } from 'zod';
import { PolicySchema } from './contract';

/** A connected program, as the owner sees it. */
export const ProgramSchema = z.object({
  id: z.string(),
  name: z.string(),
  policy: PolicySchema,
  lastUsedAt: z.number().nullable(),
});

/** A program that wants to do more than it may. */
export const QuestionSchema = z.object({
  id: z.string(),
  program: z.string(),
  policy: PolicySchema,
  expiresAt: z.number(),
});

export const OverviewSchema = z.object({
  programs: z.array(ProgramSchema),
  questions: z.array(QuestionSchema),
});
export type Overview = z.infer<typeof OverviewSchema>;

const ByIdSchema = z.object({ id: z.string() });

const ActivityPageSchema = z.object({ before: z.coerce.number().int().optional() });
const ActivitySchema = z.object({
  total: z.number(),
  nextBefore: z.number().nullable(),
  entries: z.array(
    z.object({
      at: z.number(),
      operation: z.string(),
      target: z.string().nullable(),
      outcome: z.string(),
      code: z.string().nullable(),
      program: z.string().nullable(),
    }),
  ),
});

const { defineContract } = createContractFactory<'public'>().configure({
  toolExposure: { default: ['HTTP'] },
});

/** Never a tool of an agent: an agent must not decide what an agent may do. */
const ownerOnly = ['HTTP', 'CLI'] as const;

/** What only the owner may call, over `owner.sock`. */
export const ownerContract = defineContract(
  { prefix: 'owner', scope: 'public' },
  {
    overview: {
      method: 'GET',
      path: '/overview',
      desc: 'Show the programs and what they ask for',
      expose: ownerOnly,
      tool: { name: 'owner_overview' },
      output: OverviewSchema,
    },
    watch: {
      method: 'GET',
      path: '/overview/live',
      desc: 'Follow the programs and their questions',
      stream: liveFeedStream({ state: OverviewSchema, change: OverviewSchema }),
    },
    allow: {
      method: 'POST',
      path: '/questions/allow',
      desc: 'Give a program the policy it asks for',
      expose: ownerOnly,
      tool: { name: 'owner_allow' },
      input: ByIdSchema,
      output: OverviewSchema,
    },
    deny: {
      method: 'POST',
      path: '/questions/deny',
      desc: 'Refuse what a program asks for',
      expose: ownerOnly,
      tool: { name: 'owner_deny' },
      input: ByIdSchema,
      output: OverviewSchema,
    },
    revoke: {
      method: 'POST',
      path: '/programs/revoke',
      desc: 'End a program: its key stops working',
      expose: ownerOnly,
      tool: { name: 'owner_revoke' },
      input: ByIdSchema,
      output: OverviewSchema,
    },
    activity: {
      method: 'GET',
      path: '/activity',
      desc: 'Show who asked for what, the newest first',
      expose: ownerOnly,
      tool: { name: 'owner_activity' },
      input: ActivityPageSchema,
      output: ActivitySchema,
    },
  },
);
