import { AsyncLocalStorage } from 'node:async_hooks';
import type { McpReportProgress } from '../contract/runtime-context';
import type { ToolDurability } from './durability-port';

/**
 * Internal per-call context bridged across AI SDK `ToolExecutionOptions` between
 * `fromAiSdkTools` and `mountAgent` without touching AI SDK's validated `options.context`.
 */
export interface CompatToolCallContext {
  readonly toolCallId: string;
  readonly durability?: ToolDurability;
  readonly reportProgress?: McpReportProgress;
}

const compatToolCallStorage = new AsyncLocalStorage<CompatToolCallContext>();

/**
 * Run `fn` with a `toolCallId`-scoped durability and progress context so `mountAgent`
 * tools invoked through `fromAiSdkTools` receive the runtime's call capabilities.
 */
export function runWithCompatToolCallContext<T>(
  context: CompatToolCallContext,
  fn: () => T,
): T {
  const stored: CompatToolCallContext = {
    toolCallId: context.toolCallId,
    ...(context.durability !== undefined && { durability: context.durability }),
    ...(context.reportProgress !== undefined && {
      reportProgress: context.reportProgress,
    }),
  };
  return compatToolCallStorage.run(stored, fn);
}

/**
 * Return the active compat call context only when its `toolCallId` matches the
 * current call, preventing nested calls to other mounted tools from inheriting
 * an outer tool's durability ledger or progress channel.
 */
export function currentCompatToolCallContext(
  toolCallId: string,
): CompatToolCallContext | undefined {
  const stored = compatToolCallStorage.getStore();
  return stored?.toolCallId === toolCallId ? stored : undefined;
}
