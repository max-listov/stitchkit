import { z } from 'zod';
import { bindAgentTool, defineAgentToolDescriptor } from '../agent-tool';
import { conversationOfRun } from '../context-issue';
import type { AgentRuntimeRunContext } from '../loop/runtime';
import {
  type AgentChildBudget,
  AgentChildBudgetSchema,
  type AgentChildManager,
  type AgentChildRecord,
  AgentChildRecordSchema,
} from './children';

const ChildSpawnInputSchema = z
  .object({
    childInput: z.json(),
    budget: AgentChildBudgetSchema,
    seedUptoSeq: z.int().positive().optional(),
    requestKey: z.string().min(1).max(128).optional(),
  })
  .strict();

const ChildSpawnOutputSchema = z.object({
  childConversationId: z.string(),
  state: z.string(),
  resultReference: z.string().optional(),
  result: z.unknown().optional(),
});

const ChildStartOutputSchema = z.object({
  childConversationId: z.string(),
  state: z.string(),
  resultReference: z.string().optional(),
});

const WaitAgentsInputSchema = z
  .object({
    childConversationIds: z.array(z.string().min(1)).min(1).max(16),
    timeoutMs: z.int().min(0).max(60_000).default(30_000),
  })
  .strict();

const WaitAgentsOutputSchema = z.object({
  results: z.array(ChildSpawnOutputSchema),
  pending: z.array(z.string()),
});

const SUBAGENT_DESCRIPTOR = defineAgentToolDescriptor({
  name: 'subagent',
  description: 'Run a child conversation seeded from the current durable parent history.',
  identity: { serviceName: 'agent-children', action: 'spawn', method: 'POST' },
  input: ChildSpawnInputSchema,
  output: ChildSpawnOutputSchema,
  expose: ['AGENT'],
});

const SUBAGENT_FORK_DESCRIPTOR = defineAgentToolDescriptor({
  name: 'subagent_fork',
  description:
    'Run a child conversation seeded from the parent through one exact event sequence.',
  identity: { serviceName: 'agent-children', action: 'fork', method: 'POST' },
  input: ChildSpawnInputSchema,
  output: ChildSpawnOutputSchema,
  expose: ['AGENT'],
});

const SPAWN_AGENT_DESCRIPTOR = defineAgentToolDescriptor({
  name: 'spawn_agent',
  description:
    'Start a bounded child conversation without waiting for it to finish; collect results with wait_agents.',
  identity: { serviceName: 'agent-children', action: 'start', method: 'POST' },
  input: ChildSpawnInputSchema,
  output: ChildStartOutputSchema,
  expose: ['AGENT'],
});

const WAIT_AGENTS_DESCRIPTOR = defineAgentToolDescriptor({
  name: 'wait_agents',
  description:
    'Wait up to timeoutMs for one or more child conversations of this parent and return finished outcomes alongside any still-pending ids.',
  identity: { serviceName: 'agent-children', action: 'wait', method: 'GET' },
  input: WaitAgentsInputSchema,
  output: WaitAgentsOutputSchema,
  expose: ['AGENT'],
});

const LIST_AGENTS_DESCRIPTOR = defineAgentToolDescriptor({
  name: 'list_agents',
  description: 'List the durable child graph of this conversation.',
  identity: { serviceName: 'agent-children', action: 'list', method: 'GET' },
  input: z.object({}).strict(),
  output: z.object({
    children: z.array(AgentChildRecordSchema.extend({ detail: z.unknown().optional() })),
  }),
  expose: ['AGENT'],
});

const SEND_MESSAGE_DESCRIPTOR = defineAgentToolDescriptor({
  name: 'send_message',
  description: 'Send one follow-up input to an active child conversation.',
  identity: { serviceName: 'agent-children', action: 'message', method: 'POST' },
  input: z
    .object({
      childConversationId: z.string().min(1),
      input: z.json(),
    })
    .strict(),
  output: z.object({ sent: z.literal(true) }),
  expose: ['AGENT'],
});

const INTERRUPT_AGENT_DESCRIPTOR = defineAgentToolDescriptor({
  name: 'interrupt_agent',
  description: 'Stop one active child conversation at a durable policy boundary.',
  identity: { serviceName: 'agent-children', action: 'interrupt', method: 'POST' },
  input: z.object({ childConversationId: z.string().min(1) }).strict(),
  output: z.object({ interrupted: z.literal(true) }),
  expose: ['AGENT'],
});

/**
 * Static non-executable descriptors for the built-in child tools (`createAgentChildTools`).
 * Single source of truth for catalog generation, preset validation, and live run-bound tools.
 */
export const AGENT_CHILD_TOOL_DESCRIPTORS = Object.freeze([
  SUBAGENT_DESCRIPTOR,
  SUBAGENT_FORK_DESCRIPTOR,
  SPAWN_AGENT_DESCRIPTOR,
  WAIT_AGENTS_DESCRIPTOR,
  LIST_AGENTS_DESCRIPTOR,
  SEND_MESSAGE_DESCRIPTOR,
  INTERRUPT_AGENT_DESCRIPTOR,
] as const);

/** Configuration binding child-management agent tools to a manager and active run context. */
export interface AgentChildToolsConfig {
  /**
   * What the tools call; any child manager has it. Its own limits — the
   * parent's remaining budget, the number of active children — bound what the
   * model may ask for: the tools add none of their own.
   */
  manager: Pick<
    AgentChildManager,
    'spawnChild' | 'waitChild' | 'listChildren' | 'sendMessage' | 'interruptChild'
  >;
  /** The run context `tools()` received: every tool acts for its conversation and no other. */
  run: AgentRuntimeRunContext<unknown>;
  /**
   * Optional application policy check before spawning (for example enforcing that helper
   * permissions never widen beyond the parent's, or validating allowed models and presets).
   */
  validateSpawn?(request: {
    parentConversationId: string;
    childInput: unknown;
    budget: AgentChildBudget;
    fork: boolean;
    requestKey?: string;
  }): void | Promise<void>;
  /** Optional durable result reader attached as `result` on settled child outcomes. */
  readResult?(child: AgentChildRecord): unknown | Promise<unknown>;
  /** Optional summary reader attached as `detail` on each `list_agents` entry. */
  describe?(child: AgentChildRecord): unknown | Promise<unknown>;
}

const TERMINAL_STATES = new Set(['finished', 'stopped', 'lost']);

async function formatOutcome(
  config: AgentChildToolsConfig,
  record: AgentChildRecord,
): Promise<z.output<typeof ChildSpawnOutputSchema>> {
  const result = config.readResult ? await config.readResult(record) : undefined;
  return {
    childConversationId: record.childConversationId,
    state: record.state,
    ...(record.resultReference !== undefined && {
      resultReference: record.resultReference,
    }),
    ...(result !== undefined && { result }),
  };
}

async function startChild(
  config: AgentChildToolsConfig,
  conversationId: string,
  input: z.output<typeof ChildSpawnInputSchema>,
  fork: boolean,
): Promise<AgentChildRecord> {
  if (fork && input.seedUptoSeq === undefined) {
    throw new TypeError('subagent_fork requires seedUptoSeq');
  }
  // A run already stopped spawns nothing: its cascade may have run, and a
  // child started after it would have no stop to meet.
  config.run.signal.throwIfAborted();
  await config.validateSpawn?.({
    parentConversationId: conversationId,
    childInput: input.childInput,
    budget: input.budget,
    fork,
    ...(input.requestKey !== undefined && { requestKey: input.requestKey }),
  });
  return config.manager.spawnChild({
    parentConversationId: conversationId,
    childInput: input.childInput,
    budget: input.budget,
    ...(input.seedUptoSeq !== undefined && { seedUptoSeq: input.seedUptoSeq }),
    ...(input.requestKey !== undefined && { requestKey: input.requestKey }),
  });
}

function childTool(config: AgentChildToolsConfig, conversationId: string, fork: boolean) {
  return bindAgentTool(
    fork ? SUBAGENT_FORK_DESCRIPTOR : SUBAGENT_DESCRIPTOR,
    async ({ input }) => {
      const child = await startChild(config, conversationId, input, fork);
      await config.manager.waitChild(child.childConversationId);
      const finished = (await config.manager.listChildren(conversationId)).find(
        (record) => record.childConversationId === child.childConversationId,
      );
      if (!finished) throw new Error('Child record disappeared after settlement');
      return formatOutcome(config, finished);
    },
  );
}

function waitAgentsTool(config: AgentChildToolsConfig, conversationId: string) {
  return bindAgentTool(WAIT_AGENTS_DESCRIPTOR, async ({ input }) => {
    const ids = [...new Set(input.childConversationIds)];
    const initial = await config.manager.listChildren(conversationId);
    const byId = new Map(initial.map((row) => [row.childConversationId, row]));
    for (const id of ids) {
      if (!byId.has(id)) {
        throw new TypeError(`Unknown child conversation ${id} for this parent`);
      }
    }
    const liveIds = ids.filter((id) => {
      const row = byId.get(id);
      return row !== undefined && !TERMINAL_STATES.has(row.state);
    });
    if (liveIds.length > 0 && input.timeoutMs > 0 && !config.run.signal.aborted) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => abortWait.resolve();
      const abortWait = Promise.withResolvers<void>();
      config.run.signal.addEventListener('abort', onAbort, { once: true });
      try {
        const waitAll = Promise.all(
          liveIds.map((id) => config.manager.waitChild(id).catch(() => undefined)),
        );
        const deadline = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, input.timeoutMs);
        });
        await Promise.race([waitAll, deadline, abortWait.promise]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        config.run.signal.removeEventListener('abort', onAbort);
      }
    }
    const latest = await config.manager.listChildren(conversationId);
    const latestById = new Map(latest.map((row) => [row.childConversationId, row]));
    const results: z.output<typeof ChildSpawnOutputSchema>[] = [];
    const pending: string[] = [];
    for (const id of ids) {
      const row = latestById.get(id);
      if (!row) continue;
      if (TERMINAL_STATES.has(row.state)) {
        results.push(await formatOutcome(config, row));
      } else {
        pending.push(id);
      }
    }
    return { results, pending };
  });
}

/**
 * Child tools bound to the parent conversation of one run. The address of a
 * live conversation is authority, so it comes from the run the runtime
 * started, never from the model and never from a free host argument.
 */
export function createAgentChildTools(config: AgentChildToolsConfig) {
  const { manager } = config;
  const conversationId = conversationOfRun(config.run, 'createAgentChildTools');
  return [
    childTool(config, conversationId, false),
    childTool(config, conversationId, true),
    bindAgentTool(SPAWN_AGENT_DESCRIPTOR, async ({ input }) => {
      const child = await startChild(config, conversationId, input, false);
      return {
        childConversationId: child.childConversationId,
        state: child.state,
        ...(child.resultReference !== undefined && {
          resultReference: child.resultReference,
        }),
      };
    }),
    waitAgentsTool(config, conversationId),
    bindAgentTool(LIST_AGENTS_DESCRIPTOR, async () => {
      const rows = await manager.listChildren(conversationId);
      if (!config.describe) return { children: [...rows] };
      const describe = config.describe;
      const children = await Promise.all(
        rows.map(async (row) => {
          const detail = await Promise.resolve()
            .then(() => describe(row))
            .catch(() => undefined);
          return detail !== undefined ? { ...row, detail } : row;
        }),
      );
      return { children };
    }),
    bindAgentTool(SEND_MESSAGE_DESCRIPTOR, async ({ input }) => {
      await manager.sendMessage(conversationId, input.childConversationId, input.input);
      return { sent: true as const };
    }),
    bindAgentTool(INTERRUPT_AGENT_DESCRIPTOR, async ({ input }) => {
      await manager.interruptChild(conversationId, input.childConversationId);
      return { interrupted: true as const };
    }),
  ] as const;
}
