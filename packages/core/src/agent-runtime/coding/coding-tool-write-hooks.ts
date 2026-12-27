import type {
  AgentCodingToolConfig,
  AgentCodingWriteContext,
  AgentCodingWriteHooks,
} from './coding-tool-contract';

function isWriteHookList(
  value: AgentCodingWriteHooks | readonly AgentCodingWriteHooks[],
): value is readonly AgentCodingWriteHooks[] {
  return Array.isArray(value);
}

function normalizeWriteHooks(
  hooks: AgentCodingToolConfig['writeHooks'],
): readonly AgentCodingWriteHooks[] {
  if (!hooks) return [];
  return isWriteHookList(hooks) ? hooks : [hooks];
}

/** Run every configured `beforeWrite` hook in order under the target path lock. */
export async function runBeforeWriteHooks(
  hooks: AgentCodingToolConfig['writeHooks'],
  context: AgentCodingWriteContext,
): Promise<void> {
  for (const hook of normalizeWriteHooks(hooks)) {
    await hook.beforeWrite?.(context);
  }
}

/**
 * Run every configured `afterWrite` hook in order under the target path lock.
 * Non-empty `diagnostics` blocks from hooks are joined with a blank line.
 */
export async function runAfterWriteHooks(
  hooks: AgentCodingToolConfig['writeHooks'],
  context: AgentCodingWriteContext,
): Promise<string | undefined> {
  const diagnostics: string[] = [];
  for (const hook of normalizeWriteHooks(hooks)) {
    const feedback = await hook.afterWrite?.(context);
    if (feedback && typeof feedback.diagnostics === 'string') {
      const trimmed = feedback.diagnostics.trim();
      if (trimmed.length > 0) diagnostics.push(trimmed);
    }
  }
  return diagnostics.length > 0 ? diagnostics.join('\n\n') : undefined;
}
