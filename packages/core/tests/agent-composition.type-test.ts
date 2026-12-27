import { z } from 'zod';
import {
  createMemoryAgentRuntimeStore,
  defineAgentProtocol,
} from '../src/entrypoints/agent-runtime';
import {
  createHeadlessAgentHarness,
  type HeadlessAgentModelResolver,
  loadAgentInstructions,
} from '../src/entrypoints/agent-runtime/harness';
import { composeToolLifecycle, mountAgentTools } from '../src/entrypoints/tools';

declare const models: HeadlessAgentModelResolver<{ tenant: string }>;

// Contextual inference must survive the short composition shown in the guide.
createHeadlessAgentHarness({
  protocol: defineAgentProtocol({
    context: z.object({ tenant: z.string() }),
    inputMetadata: z.object({}),
    terminalAcceptance: 'require-output',
  }),
  store: createMemoryAgentRuntimeStore(),
  models,
  instructions: {
    load: () => loadAgentInstructions({}),
    preamble: ({ context }) => context.tenant,
  },
  promptBudget: ({ contextWindow }) => ({
    contextWindow,
    reservedOutput: 100,
    toolSchemas: { value: 0, provenance: 'measured' },
    attachments: { value: 0, provenance: 'measured' },
    providerOverhead: { provenance: 'unavailable' },
  }),
  tools: ({ context, run, toolFenceLifecycle }) => {
    const tenant: string = context.tenant;
    // @ts-expect-error — the protocol context is concrete, not an untyped dictionary.
    const invalid: number = context.tenant;
    void invalid;
    return mountAgentTools([], {
      context: { tenant, assistantMessageId: run.assistantMessageId },
      access: { gate: composeToolLifecycle(toolFenceLifecycle) },
    });
  },
});
