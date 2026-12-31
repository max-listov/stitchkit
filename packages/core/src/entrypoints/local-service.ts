/**
 * A service on the owner's machine and the programs that call it. The service keeps in its own
 * SQLite database the clients, the rights of each, one execution for one command, and a journal of
 * calls; a program connects and sends commands. Bun or Node; the application opens the database and
 * owns the words, the policy and the screens.
 */

export { CONFIRMATION_HEADER, requireConfirmation } from '../contract/confirmation';
export { createLocalAccessStore } from '../local-service/access';
export type {
  AccessAnswer,
  AccessAsk,
  AccessClients,
  AccessGiven,
  AccessHolders,
  AccessUse,
  LocalAccessStore,
  LocalAccessStoreConfig,
} from '../local-service/access-contract';
export {
  type ActivityEntry,
  type ActivityJournal,
  type ActivityJournalConfig,
  type ActivityKind,
  ActivityKindSchema,
  type ActivityOrigin,
  type ActivityOutcome,
  ActivityOutcomeSchema,
  type ActivityPage,
  type ActivityQuery,
  type ActivityStart,
  type ActivityUse,
  createActivityJournal,
} from '../local-service/activity-journal';
export { LocalClientRequestStateSchema } from '../local-service/client-request-state';
export { createLocalClientStore } from '../local-service/clients';
export {
  type LocalClient,
  type LocalClientConnection,
  type LocalClientErrorCode,
  LocalClientNameSchema,
  type LocalClientRequest,
  type LocalClientRequestState,
  type LocalClientStore,
  type LocalClientStoreConfig,
} from '../local-service/clients-contract';
export {
  connectLocalService,
  type LocalServiceClients,
  type LocalServiceConfig,
  type LocalServiceConnection,
  type LocalServiceContracts,
} from '../local-service/connect';
export { LOCAL_SERVICE_MIGRATIONS, SERVICE_INTERRUPTED } from '../local-service/database';
export { keepAwake } from '../local-service/keep-awake';
export { programKeyPath } from '../local-service/program-key';
export {
  type CommandCall,
  type CommandOutcome,
  type CommandReceiptErrorCode,
  type CommandReceipts,
  type CommandReceiptsConfig,
  type CommandRecovery,
  CommandRequestIdSchema,
  createCommandReceipts,
  type RunningCommand,
} from '../local-service/receipts';
export {
  type SendCommandOptions,
  type SentCommand,
  sendCommand,
} from '../local-service/send-command';
export {
  keepServiceLogShort,
  type ServiceLogOptions,
} from '../local-service/service-log';
export { onWake, type WakeOptions } from '../local-service/wake';
