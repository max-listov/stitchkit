/**
 * POSIX Node/Bun native commands, in-process managed sidecar subprocess resources, and contract
 * operations executed in one-call child processes on top of them.
 */

export { isProcessRunning } from '../internal/process-identity';
export {
  observeProcessInstance,
  type ProcessInstanceObservation,
  type ProcessOwnerEvidence,
  probeProcessOwner,
} from '../internal/process-instance';
export {
  type ProcessInstance,
  ProcessInstanceSchema,
} from '../internal/process-instance-schema';
export { runNativeCommand } from '../process/command';
export {
  NativeCommandError,
  type NativeCommandOptions,
  type NativeCommandResult,
  type NativeCommandSettlement,
  type NativeCommandStopPolicy,
} from '../process/contract';
export { managedSubprocessResource } from '../process/managed-subprocess';
export {
  MANAGED_SUBPROCESS_ACTIVITY_STAGES,
  type ManagedSubprocessActivityConfig,
  type ManagedSubprocessActivityStage,
  type ManagedSubprocessActivityStages,
  type ManagedSubprocessCommandSpec,
  ManagedSubprocessCommandSpecSchema,
  type ManagedSubprocessCrashLoopPolicy,
  ManagedSubprocessCrashLoopPolicySchema,
  ManagedSubprocessError,
  type ManagedSubprocessErrorCode,
  ManagedSubprocessErrorCodeSchema,
  type ManagedSubprocessExit,
  ManagedSubprocessExitSchema,
  type ManagedSubprocessHandle,
  type ManagedSubprocessOutputChunk,
  type ManagedSubprocessReadinessConfig,
  type ManagedSubprocessReadinessProbeContext,
  type ManagedSubprocessResource,
  type ManagedSubprocessResourceConfig,
  type ManagedSubprocessSnapshot,
  ManagedSubprocessSnapshotSchema,
  type ManagedSubprocessState,
  ManagedSubprocessStateSchema,
  type ManagedSubprocessStopPolicy,
  ManagedSubprocessStopPolicySchema,
} from '../process/managed-subprocess-contract';
export {
  nativeOwnerLossGuardBinaryPath,
  nativeOwnerLossGuardSourcePath,
  OWNER_LOSS_GUARD_ENV,
} from '../process/native-guard';
export {
  createOperationProcesses,
  type OperationCallContext,
  type OperationProcesses,
  type OperationProcessesConfig,
} from '../process/operation';
export {
  type OperationProcessIo,
  type OperationProcessService,
  runOperationProcess,
} from '../process/operation-child';
export { serviceHelper } from '../process/service-helper';
export {
  type ServiceSearchPathOptions,
  serviceSearchPath,
} from '../process/service-search-path';
export {
  type NativeCommandStream,
  type NativeCommandStreamOptions,
  streamNativeCommand,
} from '../process/stream';
export {
  runTextCommand,
  TextCommandError,
  TextCommandLimitError,
  type TextCommandOptions,
  type TextCommandResult,
} from '../process/text-command';
