import { z } from 'zod';

/**
 * What a preserved-thinking model does with a replayed thinking block whose prefix
 * (`system`, `tools`, earlier messages) changed after the block was produced:
 * `error` rejects the request, `drop_block` drops the stale blocks and answers.
 */
const ThinkingBlockBindingSchema = z.strictObject({
  prefixMismatchBehavior: z.enum(['error', 'drop_block']),
});

/**
 * How returned thinking is shown: `summarized` text, `omitted` (empty text, signature
 * only — the default on Claude 5 models) or `updates` (only progress updates carry text).
 */
const ThinkingDisplaySchema = z.enum(['summarized', 'omitted', 'updates']);

const thinkingOutputFields = {
  display: ThinkingDisplaySchema.optional(),
  blockBinding: ThinkingBlockBindingSchema.optional(),
};

/** Thinking mode supported by the Anthropic Messages API. */
export const AnthropicThinkingPolicySchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('adaptive'), ...thinkingOutputFields }),
  z.strictObject({
    type: z.literal('enabled'),
    budgetTokens: z.int().min(1024),
    ...thinkingOutputFields,
  }),
  z.strictObject({ type: z.literal('disabled') }),
  z.strictObject({ type: z.literal('between_tools') }),
]);

/** Thinking policy inferred from `AnthropicThinkingPolicySchema`. */
export type AnthropicThinkingPolicy = z.infer<typeof AnthropicThinkingPolicySchema>;

const INTERLEAVED_THINKING_BETA = 'interleaved-thinking-2025-05-14';
const THINKING_DISPLAY_UPDATES_BETA = 'thinking-display-updates-2026-08-18';
const THINKING_BINDING_CONTROLS_BETA = 'thinking-binding-controls-2026-08-01';

/**
 * Whether a policy keeps thinking on, which brings the API's sampling limits with it.
 * `between_tools` only turns off up-front thinking: progress updates are still thinking.
 */
export function isAnthropicThinkingEnabled(
  thinking: AnthropicThinkingPolicy | undefined,
): boolean {
  return (
    thinking?.type === 'enabled' ||
    thinking?.type === 'adaptive' ||
    thinking?.type === 'between_tools'
  );
}

/** Encode a thinking policy into the wire `thinking` object. */
export function encodeAnthropicThinking(
  thinking: AnthropicThinkingPolicy | undefined,
): Record<string, unknown> | undefined {
  if (thinking === undefined) return undefined;
  if (thinking.type === 'disabled' || thinking.type === 'between_tools') {
    return { type: thinking.type };
  }
  return {
    type: thinking.type,
    ...(thinking.type === 'enabled' && { budget_tokens: thinking.budgetTokens }),
    ...(thinking.display !== undefined && { display: thinking.display }),
    ...(thinking.blockBinding !== undefined && {
      block_binding: {
        prefix_mismatch_behavior: thinking.blockBinding.prefixMismatchBehavior,
      },
    }),
  };
}

/**
 * Beta flags a thinking policy needs: interleaving for manual `enabled` thinking only
 * (adaptive interleaves on its own), plus the betas behind `display: 'updates'` and
 * `blockBinding`.
 */
export function anthropicThinkingBetas(
  thinking: AnthropicThinkingPolicy | undefined,
): string[] {
  if (
    thinking === undefined ||
    thinking.type === 'disabled' ||
    thinking.type === 'between_tools'
  ) {
    return [];
  }
  return [
    ...(thinking.type === 'enabled' ? [INTERLEAVED_THINKING_BETA] : []),
    ...(thinking.display === 'updates' ? [THINKING_DISPLAY_UPDATES_BETA] : []),
    ...(thinking.blockBinding !== undefined ? [THINKING_BINDING_CONTROLS_BETA] : []),
  ];
}
