/** Browser-safe canonical records and delivery cursor — no runtime execution or sinks. */

export {
  type AgentInputAnswer,
  AgentInputAnswerSchema,
  type AgentInputOption,
  AgentInputOptionSchema,
  type AgentInputQuestion,
  AgentInputQuestionSchema,
} from '../../agent-parts/input';
export {
  type AgentBrowserRequest,
  AgentBrowserRequestSchema,
  agentControlRealtimeContract,
} from '../../agent-runtime/browser/browser-control-contract';
export {
  type AgentController,
  type AgentControllerConfig,
  type AgentControllerState,
  createAgentController,
} from '../../agent-runtime/browser/browser-controller';
export type {
  AgentApprovalResponseInput,
  AgentBrowserCommand,
  AgentInputResponseInput,
} from '../../agent-runtime/browser/browser-controller-view';
export * from '../../agent-runtime/browser/control-interaction-schema';
export * from '../../agent-runtime/browser/control-schema';
export {
  type AgentControlView,
  type AgentConversationView,
  type AgentRunTransient,
  type AgentToolActivity,
  createAgentControlView,
  deriveAgentConversationActivity,
  deriveAgentConversationState,
  deriveAgentPendingInputs,
  reduceAgentControlDelivery,
  reduceAgentControlEvent,
  reduceAgentControlSnapshot,
} from '../../agent-runtime/browser/control-view';
export * from '../../agent-runtime/event-schema';
export * from '../../agent-runtime/schemas';
export { AgentRecordIdSchema } from '../../durability/events';
