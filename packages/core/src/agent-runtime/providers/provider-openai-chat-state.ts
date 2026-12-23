import { isRecord } from '../../internal/typed';
import type { AgentModelFinishReason, AgentModelStreamPart } from './models-driver';
import { AgentProviderError } from './provider-failure';
import { nonEmptyString } from './provider-http';
import {
  buildChatEnvelope,
  isToolCallSlotCollision,
  mergeChatRecord,
} from './provider-openai-chat-helpers';

const MAX_TOOL_CALLS = 256;

interface ActiveToolCall {
  id: string;
  rawId?: string;
  name: string;
  arguments: string;
  started: boolean;
  extraContent?: Record<string, unknown>;
}

export class DecodeState {
  responseId?: string;
  responseModelId?: string;
  responseTimestamp?: Date;
  responseProvider?: string;
  metadataEmitted = false;
  textOpen = false;
  producedOutput = false;
  sawRefusal = false;
  reasoningOpen = false;
  reasoningBlock = 0;
  reasoningDirty = false;
  finishReason: AgentModelFinishReason = 'other';
  rawFinishReason?: string;
  nativeFinishReason?: string;
  sawFinish = false;
  sawDone = false;
  sawError = false;
  rawUsage: unknown;
  reasoningDetails: Record<string, unknown>[] = [];
  toolCalls = new Map<number, ActiveToolCall>();
  activeSlotByWireIndex = new Map<number, number>();
  lastSlot?: number;
  seenIds = new Set<string>();
  constructor(
    readonly streamDeltas: boolean,
    readonly explicitUsageMeta?: unknown,
  ) {}
}

export function* closeText(state: DecodeState): Generator<AgentModelStreamPart> {
  if (!state.textOpen) return;
  state.textOpen = false;
  yield { type: 'text-end', id: 'text-0' };
}

export function* closeReasoning(
  state: DecodeState,
  provider: string,
): Generator<AgentModelStreamPart> {
  const env = buildChatEnvelope(provider, state.reasoningDetails);
  if (!state.reasoningOpen && !(env && state.reasoningDirty)) return;
  const id = `reasoning-${state.reasoningBlock}`;
  state.reasoningBlock += 1;
  state.reasoningDirty = false;
  if (!state.reasoningOpen) yield { type: 'reasoning-start', id };
  state.reasoningOpen = false;
  yield { type: 'reasoning-end', id, ...(env && { provider: env }) };
}

export function* processToolCallDelta(
  tc: Record<string, unknown>,
  state: DecodeState,
  provider: string,
): Generator<AgentModelStreamPart> {
  const fn = isRecord(tc.function) ? tc.function : undefined;
  const rawId = nonEmptyString(tc.id);
  const name = nonEmptyString(fn?.name);
  const arg = typeof fn?.arguments === 'string' ? fn.arguments : '';
  const wireIndex =
    typeof tc.index === 'number' && Number.isInteger(tc.index) && tc.index >= 0
      ? tc.index
      : undefined;
  let slot =
    wireIndex !== undefined
      ? (state.activeSlotByWireIndex.get(wireIndex) ?? wireIndex)
      : (state.lastSlot ?? 0);
  const prev = state.toolCalls.get(slot);
  if (prev !== undefined && isToolCallSlotCollision({ prev, rawId, name, arg })) {
    slot = 0;
    while (state.toolCalls.has(slot)) slot += 1;
  }
  if (wireIndex !== undefined) state.activeSlotByWireIndex.set(wireIndex, slot);
  state.lastSlot = slot;
  let entry = state.toolCalls.get(slot);
  if (!entry) {
    if (state.toolCalls.size >= MAX_TOOL_CALLS) {
      throw new AgentProviderError(
        `${provider} exceeded maximum tool calls per step (${MAX_TOOL_CALLS})`,
        { provider },
      );
    }
    const id = rawId && !state.seenIds.has(rawId) ? rawId : crypto.randomUUID();
    state.seenIds.add(id);
    entry = {
      id,
      ...(rawId && { rawId }),
      name: name ?? '',
      arguments: '',
      started: false,
    };
    state.toolCalls.set(slot, entry);
  } else {
    if (rawId && !entry.rawId) entry.rawId = rawId;
    if (name && !entry.name) entry.name = name;
  }
  if (isRecord(tc.extra_content))
    entry.extraContent = mergeChatRecord(entry.extraContent, tc.extra_content);
  if (state.streamDeltas && !entry.started && entry.name.trim()) {
    entry.started = true;
    yield { type: 'tool-input-start', toolCallId: entry.id, toolName: entry.name };
    if (entry.arguments)
      yield { type: 'tool-input-delta', toolCallId: entry.id, delta: entry.arguments };
  }
  if (arg) {
    entry.arguments += arg;
    if (state.streamDeltas && entry.started)
      yield { type: 'tool-input-delta', toolCallId: entry.id, delta: arg };
  }
}
