/**
 * `stitchkit/agent-runtime/ai-sdk` — thin optional adapter for AI SDK models and tool sets.
 *
 * Its own subpath because `ai` is an optional peer: `stitchkit/agent-runtime` owns
 * the single step loop behind `AgentModelDriver`, and this leaf adapts any AI SDK
 * `LanguageModelV4` (`ai@7`) or `ToolSet` without importing `streamText` or `generateText`. → ADR 0336.
 */
export {
  type FromAiSdkModelOptions,
  fromAiSdkModel,
} from '../../agent-runtime/providers/ai-sdk';
export { fromAiSdkTools } from '../../agent-runtime/providers/ai-sdk-tools';
