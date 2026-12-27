import { z } from 'zod';
import {
  type AgentInstructions,
  type AgentModelSystemMessage,
  normalizeAgentInstructions,
} from '../../agent-parts/model';
import type { AgentToolSet } from '../../tools/agent-tools';
import { deriveIssuedRunContext } from '../context-issue';
import type { AgentRuntimeEvent, AgentRuntimePublisher } from '../events';
import { type AgentRuntimePrepareStep, createAgentRuntime } from '../loop/runtime';
import { createAgentStateSlotStore, defineStateSlot } from '../loop/state-slots';
import { composeAgentPrompt } from '../prompt';
import type { AgentMessage, AgentRun, AgentSnapshot } from '../schemas';
import {
  type AgentHarnessAppliedInstructions,
  type AgentHarnessPendingApproval,
  type AgentHarnessPendingInput,
  AgentHarnessProfileEventSchema,
  type HarnessPendingProfile,
  type HeadlessAgentHarness,
  type HeadlessAgentHarnessConfig,
  type HeadlessAgentInstructionsConfig,
} from './harness-contract';
import {
  type AgentInstructionMissingSkill,
  AgentInstructionMissingSkillSchema,
  type AgentInstructionSnapshot,
  loadAgentInstructions,
} from './harness-instructions';
import {
  listPendingApprovals,
  listPendingInputs,
  submitHarnessApprovalResponse,
  submitHarnessInputResponse,
} from './harness-interactions';

export * from './harness-contract';
export * from './harness-instructions';

const OPENED_SKILLS_STATE_SLOT = defineStateSlot({
  name: 'harness.opened-skills',
  description: 'Skill files opened in this conversation, preserved across compaction.',
  schema: z.array(AgentInstructionMissingSkillSchema),
});

interface RunInstructionsEntry {
  readonly conversationId: string;
  readonly loaded: AgentInstructionSnapshot;
  readonly missing: readonly AgentInstructionMissingSkill[];
  preamble?: string;
  stepZeroCount?: number;
  carriedDurableSuffix?: readonly AgentModelSystemMessage[];
  lastCarriedSignature?: string;
  persistedSignature: string;
}

function serializeOpenedRefs(refs: readonly AgentInstructionMissingSkill[]): string {
  return JSON.stringify(refs.map(({ skill, file }) => `${skill}\0${file}`));
}

function trackedRefsOf(entry: RunInstructionsEntry): AgentInstructionMissingSkill[] {
  const ordered: AgentInstructionMissingSkill[] = [];
  const seen = new Set<string>();
  const push = (skill: string, file: string): void => {
    const key = `${skill}\0${file}`;
    if (seen.has(key)) return;
    seen.add(key);
    ordered.push({ skill, file });
  };
  for (const ref of entry.missing) push(ref.skill, ref.file);
  for (const ref of entry.loaded.opened()) push(ref.skill, ref.file);
  return ordered;
}

function instructionsSignature(instructions: AgentInstructions): string {
  return JSON.stringify(normalizeAgentInstructions(instructions));
}

function activeRun(snapshot: AgentSnapshot): AgentRun {
  const active = snapshot.runs.filter(
    (run) => run.state === 'running' || run.state === 'interrupt_requested',
  );
  if (active.length !== 1) {
    throw new Error('Agent harness prompt requires exactly one active run');
  }
  const run = active[0];
  if (!run) throw new Error('Agent harness active run is unavailable');
  return run;
}

function appliedInstructionsOf(
  entry: RunInstructionsEntry,
): AgentHarnessAppliedInstructions {
  return {
    revision: entry.loaded.revision,
    rules: [...entry.loaded.rules],
    catalog: [...entry.loaded.catalog],
    skipped: [...entry.loaded.skipped],
    opened: [...entry.loaded.opened()],
    missing: [...entry.missing],
  };
}

/** The profile a run was given: model, instruction evidence, tools. */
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
    instructions: prompt.instructions,
    toolNames,
  });
}

function createRunInstructionsTracker<CONTEXT>(
  store: HeadlessAgentHarnessConfig<CONTEXT>['store'],
  instructionsConfig: HeadlessAgentInstructionsConfig<CONTEXT> | undefined,
) {
  const runInstructions = new Map<string, Promise<RunInstructionsEntry>>();
  const openedSkillsStore = createAgentStateSlotStore({
    store,
    definitions: [OPENED_SKILLS_STATE_SLOT],
  });

  const persist = async (entry: RunInstructionsEntry): Promise<void> => {
    if (!instructionsConfig) return;
    const refs = trackedRefsOf(entry);
    if (refs.length === 0) return;
    const signature = serializeOpenedRefs(refs);
    if (signature === entry.persistedSignature) return;
    await openedSkillsStore.set({
      conversationId: entry.conversationId,
      name: OPENED_SKILLS_STATE_SLOT.name,
      value: refs,
      actor: 'system',
    });
    entry.persistedSignature = signature;
  };

  const load = (input: {
    readonly runId: string;
    readonly conversationId: string;
    readonly run: AgentRun;
    readonly context: CONTEXT;
    readonly signal: AbortSignal;
  }): Promise<RunInstructionsEntry> => {
    let existing = runInstructions.get(input.runId);
    if (!existing) {
      existing = (async (): Promise<RunInstructionsEntry> => {
        if (!instructionsConfig) {
          return {
            conversationId: input.conversationId,
            loaded: await loadAgentInstructions({}),
            missing: [],
            persistedSignature: '',
          };
        }
        const loaded = await instructionsConfig.load({
          context: input.context,
          signal: input.signal,
          conversationId: input.conversationId,
          run: input.run,
        });
        const snapshot = await store.loadSnapshot(input.conversationId);
        // Only scan the event log once compaction has inserted a summary; before
        // compaction the canonical message list still carries every `read_skill` call.
        const hasSummary = snapshot.messages.some(
          (message) => message.role === 'summary',
        );
        const persistedSlot = hasSummary
          ? await openedSkillsStore.get(
              input.conversationId,
              OPENED_SKILLS_STATE_SLOT.name,
            )
          : undefined;
        const persisted = persistedSlot
          ? AgentInstructionMissingSkillSchema.array().parse(persistedSlot.value)
          : [];
        const restored = await loaded.restore(snapshot.messages, persisted);
        const entry: RunInstructionsEntry = {
          conversationId: input.conversationId,
          loaded,
          missing: restored.missing,
          persistedSignature: serializeOpenedRefs(persisted),
        };
        await persist(entry);
        return entry;
      })();
      runInstructions.set(input.runId, existing);
      void existing.catch(() => {
        if (runInstructions.get(input.runId) === existing) {
          runInstructions.delete(input.runId);
        }
      });
    }
    return existing;
  };

  const finish = async (runId: string): Promise<void> => {
    const pendingLoad = runInstructions.get(runId);
    if (!pendingLoad) return;
    try {
      await persist(await pendingLoad);
    } catch {
      // Persisting opened skills must not replace a canonical terminal outcome.
    } finally {
      runInstructions.delete(runId);
    }
  };

  return { load, get: (runId: string) => runInstructions.get(runId), persist, finish };
}

function buildHarnessPrepareStep<CONTEXT, TOOLS extends AgentToolSet>(
  tracker: ReturnType<typeof createRunInstructionsTracker<CONTEXT>>,
  instructionsConfig: HeadlessAgentInstructionsConfig<CONTEXT> | undefined,
  userPrepareStep: AgentRuntimePrepareStep<CONTEXT, TOOLS> | undefined,
): AgentRuntimePrepareStep<CONTEXT, TOOLS> | undefined {
  if (!instructionsConfig) return userPrepareStep;
  return async (stepInput) => {
    const entryPromise = tracker.get(stepInput.run.id);
    if (!entryPromise) return (await userPrepareStep?.(stepInput)) ?? undefined;
    const entry = await entryPromise;
    await tracker.persist(entry);

    if (stepInput.stepNumber === 0) {
      entry.carriedDurableSuffix = normalizeAgentInstructions(
        stepInput.instructions,
      ).slice(entry.stepZeroCount ?? 0);
      const userOverride = (await userPrepareStep?.(stepInput)) ?? undefined;
      const effective = userOverride?.instructions ?? stepInput.instructions;
      entry.lastCarriedSignature = instructionsSignature(effective);
      return userOverride;
    }

    const incomingSignature = instructionsSignature(stepInput.instructions);
    if (
      entry.lastCarriedSignature !== undefined &&
      incomingSignature !== entry.lastCarriedSignature
    ) {
      // Continuation instructions from `protocol.acceptTerminal`: leave them intact for this step.
      const userOverride = (await userPrepareStep?.(stepInput)) ?? undefined;
      if (userOverride?.instructions !== undefined) {
        entry.lastCarriedSignature = instructionsSignature(userOverride.instructions);
      }
      return userOverride;
    }

    const stepSuffix = instructionsConfig.stepInstructions
      ? await instructionsConfig.stepInstructions({
          context: stepInput.context,
          instructions: entry.loaded,
          stepNumber: stepInput.stepNumber,
        })
      : undefined;
    const rebuilt: readonly AgentModelSystemMessage[] = [
      ...entry.loaded.systemMessages({
        ...(entry.preamble !== undefined && { preamble: entry.preamble }),
        ...(stepSuffix !== undefined && { stepSuffix }),
        ...(instructionsConfig.cacheControl !== undefined && {
          cacheControl: instructionsConfig.cacheControl,
        }),
      }),
      ...(entry.carriedDurableSuffix ?? []),
    ];
    const userOverride =
      (await userPrepareStep?.({
        ...stepInput,
        instructions: normalizeAgentInstructions(rebuilt),
      })) ?? undefined;
    const effective = userOverride?.instructions ?? rebuilt;
    entry.lastCarriedSignature = instructionsSignature(effective);
    if (!userOverride) return { instructions: rebuilt };
    return {
      ...userOverride,
      ...(userOverride.instructions === undefined && { instructions: rebuilt }),
    };
  };
}

/**
 * Compose the public AgentRuntime into an instruction-aware process-local harness.
 * The caller still owns supervision, model/provider policy, permissions and
 * idempotency of effects outside the runtime store.
 */
export function createHeadlessAgentHarness<CONTEXT, TOOLS extends AgentToolSet>(
  config: HeadlessAgentHarnessConfig<CONTEXT, TOOLS>,
): HeadlessAgentHarness<CONTEXT> {
  const {
    models,
    instructions: instructionsConfig,
    tools,
    promptBudget,
    onProfile,
    onProfileError,
    publish: applicationPublish,
    blockingPresentation = 'local',
    ...runtimeConfig
  } = config;
  const pending = new Map<string, HarnessPendingProfile>();
  const subscribers = new Set<(event: AgentRuntimeEvent) => void | Promise<void>>();
  const tracker = createRunInstructionsTracker<CONTEXT>(config.store, instructionsConfig);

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
    if (event.type === 'terminal') await tracker.finish(event.runId);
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

  const wrappedPrepareStep = buildHarnessPrepareStep(
    tracker,
    instructionsConfig,
    runtimeConfig.loop?.prepareStep,
  );

  const runtime = createAgentRuntime({
    ...runtimeConfig,
    ...(wrappedPrepareStep !== undefined && {
      loop: { ...runtimeConfig.loop, prepareStep: wrappedPrepareStep },
    }),
    models,
    publish,
    prompt: async ({ context, signal, model, snapshot, event }) => {
      const run = activeRun(snapshot);
      const loadedEntry = await tracker.load({
        runId: run.id,
        conversationId: snapshot.conversationId,
        run,
        context,
        signal,
      });
      const preamble = instructionsConfig?.preamble
        ? await instructionsConfig.preamble({
            context,
            instructions: loadedEntry.loaded,
            model,
          })
        : undefined;
      loadedEntry.preamble = preamble;
      const stepSuffix = instructionsConfig?.stepInstructions
        ? await instructionsConfig.stepInstructions({
            context,
            instructions: loadedEntry.loaded,
            stepNumber: 0,
          })
        : undefined;
      const systemMessages = loadedEntry.loaded.systemMessages({
        ...(preamble !== undefined && { preamble }),
        ...(stepSuffix !== undefined && { stepSuffix }),
        ...(instructionsConfig?.cacheControl !== undefined && {
          cacheControl: instructionsConfig.cacheControl,
        }),
      });
      loadedEntry.stepZeroCount = systemMessages.length;
      const profileEntry = pending.get(run.id) ?? {};
      profileEntry.prompt = {
        conversationId: snapshot.conversationId,
        model,
        instructions: appliedInstructionsOf(loadedEntry),
      };
      pending.set(run.id, profileEntry);
      await emitProfile(run.id);
      const estimateTokens = instructionsConfig?.estimateTokens;
      const prompt = composeAgentPrompt<CONTEXT>(
        systemMessages.map((message, index) => ({
          name: index === 0 ? 'harness-instructions-stable' : 'harness-instructions-step',
          stability: index === 0 ? 'stable' : 'dynamic',
          render: () => message.content,
          ...(estimateTokens && { estimateTokens }),
        })),
      );
      return prompt({
        context,
        signal,
        event,
        adaptInstructions: () => systemMessages,
        budget: await promptBudget({
          context,
          contextWindow: model.descriptor.contextWindow,
        }),
      });
    },
    tools: async (runContext) => {
      const loadedEntry = await tracker.load({
        runId: runContext.run.id,
        conversationId: runContext.run.conversationId,
        run: runContext.run,
        context: runContext.context,
        signal: runContext.signal,
      });
      const mounted = await tools(
        deriveIssuedRunContext(runContext, {
          ...runContext,
          instructions: loadedEntry.loaded,
        }),
      );
      const profileEntry = pending.get(runContext.run.id) ?? {};
      profileEntry.toolNames = Object.keys(mounted).sort();
      pending.set(runContext.run.id, profileEntry);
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
