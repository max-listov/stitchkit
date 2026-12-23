import type { AgentProviderEnvelope } from '../../agent-parts/parts';
import type { AgentToolSet } from '../../tools/agent-tools';
import type { AgentModelFinishReason } from '../providers/models-driver';
import type {
  AgentStepToolCall,
  AgentStepToolResult,
} from '../providers/models-driver-step';
import { AgentMessagePartSchema } from '../schemas';
import {
  mergeProviderEnvelopes,
  type RunExecution,
  type RunExecutionState,
  transientSequence,
} from './run-execution-state';

interface HeldTextSegment {
  readonly id: string;
  insertIndex: number;
  text: string;
  provider?: AgentProviderEnvelope;
}

interface StepTextTracking {
  heldSegments: HeldTextSegment[];
  activeById: Map<string, HeldTextSegment>;
  closedById: Map<string, HeldTextSegment>;
  activeUnnamed: HeldTextSegment | undefined;
  toolCalls: AgentStepToolCall[];
  toolResults: AgentStepToolResult[];
  /** Where each client tool call of the step stood in `state.parts` when the provider streamed it. */
  toolCallAnchors: Map<string, number>;
}

const stepTextTracking = new WeakMap<RunExecutionState, StepTextTracking>();

function trackingOf(state: RunExecutionState): StepTextTracking {
  const existing = stepTextTracking.get(state);
  if (existing) return existing;
  const fresh: StepTextTracking = {
    heldSegments: [],
    activeById: new Map(),
    closedById: new Map(),
    activeUnnamed: undefined,
    toolCalls: [],
    toolResults: [],
    toolCallAnchors: new Map(),
  };
  stepTextTracking.set(state, fresh);
  return fresh;
}

/** Reset per-step held-text segment tracking and step tool call/result snapshots. */
export function resetStepTextTracking(state: RunExecutionState): void {
  const track = trackingOf(state);
  track.heldSegments = [];
  track.activeById.clear();
  track.closedById.clear();
  track.activeUnnamed = undefined;
  track.toolCalls = [];
  track.toolResults = [];
  track.toolCallAnchors.clear();
}

/** Remember where a client tool call the provider is streaming stands among the step's parts. */
export function anchorStepToolCall(state: RunExecutionState, toolCallId: string): void {
  trackingOf(state).toolCallAnchors.set(toolCallId, state.parts.length);
}

/**
 * Record a client tool call in the draft at the position the provider emitted it, not where
 * its execution reached the loop: a preserved-thinking model (Claude 5.x) refuses history whose
 * thinking blocks moved relative to the tool calls between them.
 */
export function insertStepToolCallPart(
  state: RunExecutionState,
  toolCallId: string,
  part: RunExecutionState['parts'][number],
): void {
  const track = trackingOf(state);
  const anchor = track.toolCallAnchors.get(toolCallId);
  track.toolCallAnchors.delete(toolCallId);
  if (anchor === undefined || anchor >= state.parts.length) {
    state.parts.push(part);
    return;
  }
  state.parts.splice(anchor, 0, part);
  for (const [id, index] of track.toolCallAnchors) {
    if (index >= anchor) track.toolCallAnchors.set(id, index + 1);
  }
  // Text held at this same position was streamed before the call, so it stays in front of it.
  for (const seg of track.heldSegments) {
    if (seg.insertIndex > anchor) seg.insertIndex += 1;
  }
}

/** Start a held text segment at the current chronological position in `state.parts`. */
export function startHeldStepTextSegment(
  state: RunExecutionState,
  id: string | undefined,
  provider: AgentProviderEnvelope | undefined,
): void {
  const track = trackingOf(state);
  const seg: HeldTextSegment = {
    id: id ?? '',
    insertIndex: state.parts.length,
    text: '',
    ...(provider !== undefined && { provider }),
  };
  track.heldSegments.push(seg);
  if (id !== undefined) {
    track.closedById.delete(id);
    track.activeById.set(id, seg);
  } else {
    track.activeUnnamed = seg;
  }
}

/** Append a held text delta (and merge its provider envelope) onto its active segment. */
export function appendHeldStepTextDelta(
  state: RunExecutionState,
  id: string | undefined,
  text: string,
  provider: AgentProviderEnvelope | undefined,
): void {
  const track = trackingOf(state);
  let seg = id !== undefined ? track.activeById.get(id) : track.activeUnnamed;
  if (!seg) {
    seg = {
      id: id ?? '',
      insertIndex: state.parts.length,
      text: '',
      ...(provider !== undefined && { provider }),
    };
    track.heldSegments.push(seg);
    if (id !== undefined) track.activeById.set(id, seg);
    else track.activeUnnamed = seg;
  } else if (provider !== undefined) {
    const merged = mergeProviderEnvelopes(seg.provider, provider);
    if (merged !== undefined) seg.provider = merged;
  }
  seg.text += text;
  state.stepGuard.text += text;
}

/** Close a held text segment and merge any trailing provider envelope. */
export function endHeldStepTextSegment(
  state: RunExecutionState,
  id: string | undefined,
  provider: AgentProviderEnvelope | undefined,
): void {
  const track = trackingOf(state);
  const seg =
    id !== undefined
      ? (track.activeById.get(id) ?? track.closedById.get(id))
      : track.activeUnnamed;
  if (seg) {
    if (provider !== undefined) {
      const merged = mergeProviderEnvelopes(seg.provider, provider);
      if (merged !== undefined) seg.provider = merged;
    }
    if (id !== undefined) {
      track.closedById.set(id, seg);
      track.activeById.delete(id);
    } else {
      track.activeUnnamed = undefined;
    }
    return;
  }
  if (provider !== undefined && id !== undefined) {
    const created: HeldTextSegment = {
      id,
      insertIndex: state.parts.length,
      text: '',
      provider,
    };
    track.heldSegments.push(created);
    track.closedById.set(id, created);
  }
}

/** Record a tool call observed during the current step for `filterStepText` on abort/finish. */
export function recordStepToolCallForTextBarrier(
  state: RunExecutionState,
  call: AgentStepToolCall,
): void {
  trackingOf(state).toolCalls.push(call);
}

/** Record a tool result observed during the current step for `filterStepText` on abort/finish. */
export function recordStepToolResultForTextBarrier(
  state: RunExecutionState,
  result: AgentStepToolResult,
): void {
  trackingOf(state).toolResults.push(result);
}

export interface FlushHeldStepTextContext {
  readonly finishReason?: AgentModelFinishReason;
  readonly toolCalls?: readonly AgentStepToolCall[];
  readonly toolResults?: readonly AgentStepToolResult[];
}

export type HeldStepTextSegmentOverride =
  | { readonly id: string; readonly action: 'keep' }
  | { readonly id: string; readonly action: 'drop' }
  | { readonly id: string; readonly action: 'replace'; readonly text: string };

export interface FlushHeldStepTextOutcome {
  readonly hadHeldText: boolean;
  readonly releasedText: string | undefined;
  readonly rawText: string;
  readonly segmentOverrides?: readonly HeldStepTextSegmentOverride[];
}

/**
 * Flush held step text segments when no tool failed (with optional `filterStepText`),
 * inserting each surviving segment at its own chronological position in `state.parts`
 * with its own provider envelope and returning per-segment overrides so
 * `stepResponseMessages` stays synchronized with subscribers and history.
 */
export async function flushHeldStepTextWithOutcome<CONTEXT, TOOLS extends AgentToolSet>(
  execution: RunExecution<CONTEXT, TOOLS>,
  interrupted: boolean,
  context?: FlushHeldStepTextContext,
): Promise<FlushHeldStepTextOutcome> {
  const { state } = execution;
  const { toolFailed } = state.stepGuard;
  const track = trackingOf(state);
  const heldSegments = [...track.heldSegments];
  const trackedCalls = [...track.toolCalls];
  const trackedResults = [...track.toolResults];
  state.stepGuard = { text: '', toolFailed: false, reasoningChars: 0 };
  resetStepTextTracking(state);

  const nonEmpty = heldSegments.filter((seg) => seg.text.length > 0);
  if (nonEmpty.length === 0) {
    return { hadHeldText: false, releasedText: undefined, rawText: '' };
  }
  const rawText = nonEmpty.map((seg) => seg.text).join('');
  if (toolFailed) {
    return {
      hadHeldText: true,
      releasedText: undefined,
      rawText,
      segmentOverrides: heldSegments.map((seg) => ({ id: seg.id, action: 'drop' })),
    };
  }

  const filter = execution.dependencies.config.loop?.stepBarriers?.filterStepText;
  const filterContext = {
    step: state.step,
    interrupted,
    finishReason: context?.finishReason ?? (interrupted ? 'interrupted' : 'other'),
    toolCalls: context?.toolCalls ?? trackedCalls,
    toolResults: context?.toolResults ?? trackedResults,
  };
  const surviving: Array<{
    readonly insertIndex: number;
    readonly text: string;
    readonly provider?: AgentProviderEnvelope;
  }> = [];
  const overrides: HeldStepTextSegmentOverride[] = [];
  let changed = false;

  for (const seg of heldSegments) {
    if (seg.text.length === 0) {
      overrides.push({ id: seg.id, action: 'keep' });
      continue;
    }
    const released = filter ? filter(seg.text, filterContext) : seg.text;
    if (!released || released.length === 0) {
      changed = true;
      overrides.push({ id: seg.id, action: 'drop' });
      continue;
    }
    if (released !== seg.text) {
      changed = true;
      overrides.push({ id: seg.id, action: 'replace', text: released });
    } else {
      overrides.push({ id: seg.id, action: 'keep' });
    }
    surviving.push({
      insertIndex: seg.insertIndex,
      text: released,
      ...(seg.provider !== undefined && { provider: seg.provider }),
    });
  }

  if (surviving.length === 0) {
    return {
      hadHeldText: true,
      releasedText: undefined,
      rawText,
      ...(changed && { segmentOverrides: overrides }),
    };
  }

  let offset = 0;
  for (const seg of surviving) {
    const textPart = AgentMessagePartSchema.parse({
      type: 'text',
      text: seg.text,
      ...(seg.provider !== undefined && { provider: seg.provider }),
    });
    const targetIndex = Math.min(seg.insertIndex + offset, state.parts.length);
    state.parts.splice(targetIndex, 0, textPart);
    for (const [id, index] of track.toolCallAnchors) {
      if (index >= targetIndex) track.toolCallAnchors.set(id, index + 1);
    }
    offset += 1;
  }

  if (state.firstOutputAt === undefined) state.firstOutputAt = performance.now();
  await execution.operationLifecycle.firstOutput();
  const { publish, now, runtimeEpoch } = execution.dependencies;
  for (const seg of surviving) {
    state.transientChars.text += seg.text.length;
    await publish({
      type: 'assistant-delta',
      conversationId: state.run.conversationId,
      runId: state.run.id,
      runtimeEpoch,
      sequence: transientSequence(state),
      textDelta: seg.text,
      emittedAt: now().toISOString(),
    });
  }
  return {
    hadHeldText: true,
    releasedText: surviving.map((seg) => seg.text).join(''),
    rawText,
    ...(changed && { segmentOverrides: overrides }),
  };
}
