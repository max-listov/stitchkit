/**
 * `stitchkit/cli` — the CLI transport entrypoint.
 *
 * `createCli` turns a `defineContract` into a command-line program, the fourth
 * surface alongside the HTTP API, MCP tools and agent tools. This entrypoint is
 * deliberately light: it pulls in neither the MCP SDK nor the `ai` package, so a
 * consumer can build a CLI binary without those optional peers.
 *
 * stitchkit ships no executable — write your own:
 *
 * ```ts
 * #!/usr/bin/env node
 * import { createCli } from 'stitchkit/cli';
 * await createCli({
 *   name: 'myapp',
 *   version: '1.0.0',
 *   services: [...],
 *   access: { gate: authGate },
 * });
 * ```
 *
 * and point your app's `package.json` `bin` at it.
 */

export { compareCliVersions } from '../internal/version-order';
export {
  type CliGlobalOptionsParse,
  type CliRunOptions,
  extractCliGlobalOptions,
  type ParsedCliArgs,
  parseCliArgs,
} from '../tools/cli/args';
export type { CliArgvRoute, CliRouteOptions } from '../tools/cli/args-classify';
export { routeCliArgv } from '../tools/cli/args-route';
export {
  type CliFrameworkOptions,
  type CliInvocationScan,
  type CliInvocationScanOptions,
  scanCliInvocation,
} from '../tools/cli/args-scan';
export type { CliResultView } from '../tools/cli/args-view';
export { CliArgumentError } from '../tools/cli/argument-error';
export {
  type CliCheckpoint,
  type CliCheckpointEntry,
  readCliCheckpoint,
  writeCliCheckpoint,
} from '../tools/cli/checkpoint';
export {
  type CliCommandContext,
  type CliCommandDefinition,
  type CliCommandDefinitionBase,
  type CliCommandDefinitionWithOutput,
  type CliCommandDefinitionWithoutOutput,
  type CliCommandWriters,
  type CliResultPolicy,
  defineCliCommand,
  defineCliResult,
} from '../tools/cli/command';
export {
  type ConfirmInTerminalOptions,
  confirmInTerminal,
} from '../tools/cli/confirm';
export {
  type CliCommandName,
  type CliCommandSettings,
  type CliConfig,
  type CliInvocationResult,
  type CliInvoker,
  type CliInvokerCommand,
  type CliInvokerConfig,
  type CliSurfaceSource,
  cliInvocationResult,
  createCli,
  createCliInvoker,
} from '../tools/cli/create-cli';
export {
  type CliWriters,
  cliExitCode,
  DEFAULT_EXIT_CODES,
  type EmitOptions,
  type ExitCodeMap,
  emitResult,
} from '../tools/cli/format';
export {
  type CliInstallerConfig,
  renderCliInstaller,
} from '../tools/cli/installer';
export {
  defineLocalKeyInitCommand,
  type LocalKeyInitCommandConfig,
  type LocalKeyInitOutput,
  LocalKeyInitOutputSchema,
} from '../tools/cli/local-key-command';
export {
  assertCliPublishable,
  type CliBuildAsset,
  CliBuildAssetSchema,
  type CliBuildManifest,
  CliBuildManifestSchema,
  type CliBuildStamp,
  CliBuildStampSchema,
  type CliBuildTarget,
  CliBuildTargetSchema,
  currentCliBuildTarget,
  formatCliBuildStamp,
  selectCliBuildAsset,
} from '../tools/cli/manifest';
export type { CliPresentationPolicyConfig } from '../tools/cli/policy';
export {
  type CliProfileDefaultPolicy,
  CliProfileError,
  type CliProfileStore,
  type CliProfileStoreConfig,
  createCliProfileStore,
  type ResolvedCliProfile,
} from '../tools/cli/profile';
export {
  defineRegisterCommand,
  defineUninstallCommand,
  type ProgramCommandsOptions,
  type UninstallCommandOptions,
} from '../tools/cli/program-commands';
export {
  type ReadSecretFileOptions,
  type ReadSecretOptions,
  readSecret,
  readSecretFile,
  type SecretInputStream,
} from '../tools/cli/secret';
export {
  defineSettingsCommand,
  type SettingsCommandOptions,
  SettingsCommandOutputSchema,
} from '../tools/cli/settings-command';
export { defineShownCommand, type ShownCommandOptions } from '../tools/cli/shown-command';
export {
  type CliBuildSignature,
  CliBuildSignatureSchema,
  type CliSignatureVerdict,
  type CliSigningKey,
  type CliTrustRoot,
  CliTrustRootSchema,
  cliManifestSigningPayload,
  cliSignatureAccepted,
  signCliManifest,
  verifyCliManifest,
} from '../tools/cli/signature';
export {
  defineStatusCommand,
  type ProfileServersConfig,
  profileServers,
  type StatusCommandOptions,
} from '../tools/cli/status-command';
export {
  type CliStep,
  type CliStepFailure,
  type CliStepOptions,
  startCliStep,
} from '../tools/cli/steps';
export {
  type CliBatchCommandConfig,
  type CliStreamAnswer,
  type CliStreamCommandConfig,
  type CliStreamHooks,
  defineCliBatchCommand,
  defineCliStreamCommand,
  runCliStream,
} from '../tools/cli/stream';
export {
  type AppliedCliUpdate,
  applyCliUpdate,
  type CliRollbackConfig,
  type CliUpdateApplyConfig,
  type CliUpdateCheck,
  type CliUpdateCheckConfig,
  type CliUpdateDeltaConfig,
  checkCliUpdate,
  type RolledBackCliUpdate,
  rollbackCliUpdate,
} from '../tools/cli/update';
export { type CliViewOutput, renderCliView } from '../tools/cli/view';
export { type CliWaitConfig, type PollParams, pollUntilDone } from '../tools/cli/wait';
export type {
  RuntimeToolDefinition,
  RuntimeToolDefinitionWithOutput,
  RuntimeToolDefinitionWithoutOutput,
} from '../tools/runtime-tool-declaration';
/**
 * The second half of `parseCliArgs`. The parser leaves array and object values
 * as strings on purpose, because `executeToolMethod` runs this pass next; a
 * consumer that parses argv and then sends the call itself needs both halves,
 * and reaching for the `stitchkit/tools` barrel to get one function would pull
 * the MCP and AI peers into a binary this entrypoint keeps free of them.
 */
export { coerceJsonArgs } from '../tools/schema/coerce';
