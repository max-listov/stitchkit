import type { AgentToolSet } from '../../tools/agent-tools';
import type { AgentRuntimeEvent, AgentRuntimePublisher } from '../events';
import { createAgentRuntime } from '../loop/runtime';
import { composeAgentPrompt } from '../prompt';
import type { AgentMessage, AgentSnapshot } from '../schemas';
import {
  type AgentHarnessPendingApproval,
  type AgentHarnessPendingInput,
  AgentHarnessProfileEventSchema,
  type HarnessPendingProfile,
  type HeadlessAgentHarness,
  type HeadlessAgentHarnessConfig,
} from './harness-contract';
import {
  listPendingApprovals,
  listPendingInputs,
  submitHarnessApprovalResponse,
  submitHarnessInputResponse,
} from './harness-interactions';
import {
  renderHarnessResources,
  resolveHarnessLimits,
  validateHarnessResources,
} from './harness-resources';

export * from './harness-contract';
export * from './harness-file-resources';

function activeRunId(snapshot: AgentSnapshot): string {
  const active = snapshot.runs.filter(
    (run) => run.state === 'running' || run.state === 'interrupt_requested',
  );
  if (active.length !== 1) {
    throw new Error('Agent harness prompt requires exactly one active run');
  }
  const run = active[0];
  if (!run) throw new Error('Agent harness active run is unavailable');
  return run.id;
}

/** The profile a run was given: model, resources with provenance, diagnostics, tools. */
function profileEventOf(
  runId: string,
  prompt: NonNullable<HarnessPendingProfile['prompt']>,
  toolNames: readonly string[],
) {
  return AgentHarnessProfileEventSchema.parse({
    schemaVersion: 1,
    type: 'profile-applied',
    conversationId: prompt.conversationId,
    runId,
    model: prompt.model.descriptor,
    resources: prompt.resources.map(({ kind, name, provenance }) => ({
      kind,
      name,
      provenance,
    })),
    diagnostics: prompt.diagnostics,
    toolNames,
  });
}

/**
 * Compose the public AgentRuntime into a resource-aware process-local harness.
 * The caller still owns supervision, model/provider policy, permissions and
 * idempotency of effects outside the runtime store.
 */
export function createHeadlessAgentHarness<CONTEXT, TOOLS extends AgentToolSet>(
  config: HeadlessAgentHarnessConfig<CONTEXT, TOOLS>,
): HeadlessAgentHarness<CONTEXT> {
  const {
    models,
    resources,
    tools,
    promptBudget,
    estimateResourceTokens,
    limits: inputLimits,
    onProfile,
    onProfileError,
    publish: applicationPublish,
    blockingPresentation = 'local',
    ...runtimeConfig
  } = config;
  const limits = resolveHarnessLimits(inputLimits);
  const pending = new Map<string, HarnessPendingProfile>();
  const subscribers = new Set<(event: AgentRuntimeEvent) => void | Promise<void>>();

  const emitProfile = async (runId: string): Promise<void> => {
    const entry = pending.get(runId);
    if (!entry?.prompt || !entry.toolNames || entry.emitting) return entry?.emitting;
    const event = profileEventOf(runId, entry.prompt, entry.toolNames);
    const emitting = (async () => {
      try {
        await onProfile?.(event);
      } catch (error) {
        try {
          await onProfileError?.({ event, error });
        } catch {
          // Profile delivery is observation and cannot replace a canonical run outcome.
        }
      } finally {
        pending.delete(runId);
      }
    })();
    entry.emitting = emitting;
    return emitting;
  };

  const presentationMessage = (message: AgentMessage): AgentMessage =>
    blockingPresentation === 'parent'
      ? {
          ...message,
          parts: message.parts.filter(
            (part) =>
              part.type !== 'tool-approval-request' && part.type !== 'tool-input-request',
          ),
        }
      : message;
  const publish: AgentRuntimePublisher = async (rawEvent) => {
    let event = rawEvent;
    if (
      blockingPresentation === 'parent' &&
      (event.type === 'assistant-checkpoint' || event.type === 'terminal')
    ) {
      event = { ...event, message: presentationMessage(event.message) };
    }
    try {
      await applicationPublish?.(event);
    } finally {
      for (const subscriber of subscribers) {
        void Promise.resolve(subscriber(event)).catch(() => {
          // A control observer cannot delay or replace the canonical run outcome.
        });
      }
      if (event.type === 'terminal') pending.delete(event.runId);
    }
  };

  const runtime = createAgentRuntime({
    ...runtimeConfig,
    models,
    publish,
    prompt: async ({ context, signal, model, snapshot, event }) => {
      const loaded = validateHarnessResources(
        await resources.load({ context, signal, model, snapshot }),
        limits,
      );
      try {
        await resources.onDiagnostics?.({ context, diagnostics: loaded.diagnostics });
      } catch {
        // Resource diagnostics are evidence; their observer does not own execution.
      }
      const runId = activeRunId(snapshot);
      const entry = pending.get(runId) ?? {};
      entry.prompt = {
        conversationId: snapshot.conversationId,
        model,
        resources: loaded.resources,
        diagnostics: loaded.diagnostics,
      };
      pending.set(runId, entry);
      await emitProfile(runId);
      const prompt = composeAgentPrompt<CONTEXT>([
        {
          name: 'harness-resources',
          stability: 'dynamic',
          render: () => renderHarnessResources(loaded.resources),
          ...(estimateResourceTokens && { estimateTokens: estimateResourceTokens }),
        },
      ]);
      return prompt({
        context,
        signal,
        event,
        budget: await promptBudget({
          context,
          contextWindow: model.descriptor.contextWindow,
        }),
      });
    },
    tools: async (runContext) => {
      const mounted = await tools(runContext);
      const entry = pending.get(runContext.run.id) ?? {};
      entry.toolNames = Object.keys(mounted).sort();
      pending.set(runContext.run.id, entry);
      await emitProfile(runContext.run.id);
      return mounted;
    },
  });

  const pendingApprovals = async (
    conversationId: string,
  ): Promise<readonly AgentHarnessPendingApproval[]> =>
    listPendingApprovals(await config.store.loadSnapshot(conversationId), conversationId);

  const pendingInputs = async (
    conversationId: string,
  ): Promise<readonly AgentHarnessPendingInput[]> =>
    listPendingInputs(await config.store.loadSnapshot(conversationId), conversationId);

  return {
    ...runtime,
    snapshot: async (conversationId) => {
      const snapshot = await config.store.loadSnapshot(conversationId);
      return { ...snapshot, messages: snapshot.messages.map(presentationMessage) };
    },
    subscribe(listener) {
      subscribers.add(listener);
      return () => subscribers.delete(listener);
    },
    pendingApprovals,
    respondToApproval: (input) => submitHarnessApprovalResponse(config, runtime, input),
    pendingInputs,
    respondToInput: (input) => submitHarnessInputResponse(config, runtime, input),
  };
}

export * from './harness-control';
