import type { AgentProviderEnvelope } from '../agent-parts/parts';
import { isRecord } from '../internal/typed';
import type { AgentMessage } from './schemas';

/**
 * Whether the provider checks this reasoning against everything that preceded it.
 *
 * Claude signs a thinking block over the messages before it, sent natively or through a router
 * that reports `reasoning_details`. Other providers' reasoning carries no such claim and survives
 * a shortened history.
 */
function isPrefixBound(provider: AgentProviderEnvelope | undefined): boolean {
  if (provider === undefined) return false;
  if (provider.provider === 'anthropic') return true;
  const details = provider.data.reasoning_details;
  return (
    Array.isArray(details) &&
    details.some(
      (item) =>
        isRecord(item) &&
        typeof item.format === 'string' &&
        item.format.startsWith('anthropic'),
    )
  );
}

/**
 * Drop the reasoning that a cut earlier in the history made invalid.
 *
 * Once older messages are summarised or evicted, a kept turn's thinking refers to content that is
 * gone, and a preserved-thinking model refuses the request. All of it leaves the turn, because a
 * gap between two blocks invalidates the later one too. The turn in progress — everything after
 * the last user message — keeps its reasoning: its tool round still needs it.
 */
export function dropPrefixBoundReasoning(
  messages: readonly AgentMessage[],
  producedBeforeCut: (message: AgentMessage) => boolean = () => true,
): readonly AgentMessage[] {
  const lastUser = messages.findLastIndex((message) => message.role === 'user');
  return messages.map((message, index) => {
    if (
      index >= lastUser ||
      message.role !== 'assistant' ||
      !producedBeforeCut(message)
    ) {
      return message;
    }
    const parts = message.parts.filter(
      (part) => part.type !== 'reasoning' || !isPrefixBound(part.provider),
    );
    return parts.length === message.parts.length ? message : { ...message, parts };
  });
}

/** Apply a compaction's cut: turns older than the newest summary lose their bound reasoning. */
export function dropReasoningBeforeSummary(
  messages: readonly AgentMessage[],
): readonly AgentMessage[] {
  const summary = messages.findLast((message) => message.role === 'summary');
  if (summary === undefined) return messages;
  const cutAt = Date.parse(summary.createdAt);
  return dropPrefixBoundReasoning(
    messages,
    (message) =>
      message.conversationId === summary.conversationId &&
      Date.parse(message.createdAt) <= cutAt,
  );
}
