/**
 * Host service supervision primitives: verified versioned artifact activation,
 * Linux `systemd` and macOS `launchd` unit rendering/inspection/reload with
 * automatic rollback, and live process / Unix-socket identity verification.
 *
 * Host commands run by absolute path with a declared environment, never through the
 * caller's `PATH`: `/usr/bin/systemctl`, `/bin/launchctl`, `/usr/bin/plutil`. Verifying
 * Unix-socket ownership with the default process adapter requires iproute2 `ss` at
 * `/usr/bin/ss` or `/usr/sbin/ss`; without it the check answers `socket-unverifiable`.
 */

export { embeddedFile } from '../internal/bun-command';
export {
  freezeManifestTrustRoot,
  type ManifestSignature,
  ManifestSignatureSchema,
  type ManifestSignatureVerdict,
  type ManifestSigningKey,
  type ManifestTrustRoot,
  ManifestTrustRootSchema,
  manifestSigningPayload,
  type SignManifestOptions,
  signManifest,
  type VerifyManifestSignatureOptions,
  verifyManifestSignature,
} from '../internal/signed-manifest';
export {
  type VerifiedArtifact,
  type VerifiedArtifactFile,
  type VerifyArtifactOptions,
  verifyArtifactDirectory,
} from '../service-host/artifact';
export {
  type ActivatedArtifactResult,
  type ActivateVersionedArtifactOptions,
  activateVersionedArtifact,
  type RollbackArtifactResult,
  type RollbackVersionedArtifactOptions,
  rollbackVersionedArtifact,
} from '../service-host/artifact-activation';
export {
  ARTIFACT_MANIFEST_FILENAME,
  type ArtifactErrorCode,
  type ArtifactFileEntry,
  ArtifactFileEntrySchema,
  type ArtifactManifest,
  ArtifactManifestSchema,
  ArtifactVerificationError,
  computeArtifactManifestDigest,
  DEFAULT_ARTIFACT_MAX_FILE_BYTES,
  DEFAULT_ARTIFACT_MAX_FILES,
} from '../service-host/artifact-manifest';
export {
  type BuildBunProgramOptions,
  type BuiltBunProgram,
  type BunProgramPlugin,
  type BunProgramTarget,
  buildBunProgram,
} from '../service-host/bun-program';
export { BunProgramError } from '../service-host/bun-program-error';
export { startConfigReloader } from '../service-host/config-reloader';
export {
  type ConfigReloader,
  type ConfigReloaderError,
  type ConfigReloaderOptions,
  type ConfigReloaderPhase,
  type ConfigReloaderShutdownOptions,
  type ConfigReloaderShutdownResult,
  type ConfigReloaderState,
  type ConfigReloaderStatus,
  type ConfigReloaderUpdate,
  DEFAULT_CONFIG_START_TIMEOUT_MS,
  DEFAULT_CONFIG_STOP_TIMEOUT_MS,
  DEFAULT_CONFIG_UPDATE_TIMEOUT_MS,
} from '../service-host/config-reloader-contract';
export {
  type ConfigReloaderClock,
  type ConfigSource,
  type ConfigSourceReading,
  createJsonConfigSource,
  type JsonConfigSourceOptions,
} from '../service-host/config-reloader-source';
export type { ServiceHostPathState } from '../service-host/host-adapter';
export {
  explainHostRefusal,
  type HostRefusalCode,
  type HostRefusalHints,
} from '../service-host/host-refusal';
export {
  type ArgvMatchMode,
  createDefaultProcessIdentityAdapter,
  type ProcessIdentityAdapter,
  type ProcNetUnixSocket,
  parseProcNetUnixListeningSockets,
  type SupervisedProcessConflictReason,
  type SupervisedProcessUnavailableReason,
  type SupervisedProcessVerification,
  type VerifySupervisedProcessOptions,
  verifySupervisedProcess,
} from '../service-host/identity';
export {
  type BootoutLaunchdJobOptions,
  bootoutLaunchdJob,
  type InspectLaunchdJobOptions,
  inspectLaunchdJob,
  type LaunchdReloadResult,
  type ReloadLaunchdJobOptions,
  reloadLaunchdJob,
} from '../service-host/launchd';
export {
  isLaunchdStartingState,
  type LaunchdDomain,
  type LaunchdDomainTarget,
  type LaunchdJobInspection,
  parseLaunchctlPrint,
  type ResolveLaunchdDomainOptions,
  resolveLaunchdDomain,
} from '../service-host/launchd-inspect';
export {
  createDefaultLaunchdHostAdapter,
  type LaunchdCommandResult,
  type LaunchdHostAdapter,
  type LintLaunchdPlistOptions,
  lintLaunchdPlist,
  PLUTIL_PATH,
  type ReadLaunchdPlistOptions,
  readLaunchdPlist,
} from '../service-host/launchd-plist';
export {
  type LaunchdCalendarInterval,
  LaunchdCalendarIntervalSchema,
  LaunchdJobError,
  type LaunchdJobErrorCode,
  LaunchdKeepAliveSchema,
  type LaunchdPlistConfig,
  LaunchdPlistConfigSchema,
  type LaunchdSessionType,
  LaunchdSessionTypeSchema,
  renderLaunchdPlist,
} from '../service-host/launchd-render';
export type { ServiceProcesses } from '../service-host/process-names';
export {
  createProductPause,
  type PausableService,
  type ProductPause,
  ProductPauseError,
  type ProductPauseErrorCode,
  type ProductPauseOptions,
  type ProductPausePart,
  type ProductPauseRecord,
  ProductPauseRecordSchema,
  type ProductPauseResult,
  type ProductResumeResult,
  servicePart,
} from '../service-host/product-pause';
export {
  type InstalledProgram,
  type InstallProgramOptions,
  installProgram,
} from '../service-host/program-place';
export type { ServiceReady } from '../service-host/service-readiness';
export {
  type ApplySystemdUnitOptions,
  installAndStartSystemdUnit,
  reloadSystemdUnit,
  type SystemdApplyResult,
} from '../service-host/systemd';
export {
  type CheckSystemdUnitOptions,
  checkSystemdUnit,
  createDefaultSystemdHostAdapter,
  type SystemdCommandResult,
  type SystemdHostAdapter,
  type SystemdUnitCheckResult,
  type SystemdUnitCheckStatus,
  type SystemdUnitQueryOptions,
  systemdMainPid,
  systemdUnitActive,
} from '../service-host/systemd-inspect';
export {
  renderSystemdServiceUnit,
  type SystemdServiceUnitConfig,
  SystemdServiceUnitConfigSchema,
} from '../service-host/systemd-render';
export {
  type SystemdBindReadOnlyPath,
  type SystemdScope,
  SystemdScopeSchema,
  SystemdUnitError,
  type SystemdUnitErrorCode,
} from '../service-host/systemd-render-shared';
export { createSystemdService } from '../service-host/systemd-service';
export type {
  SystemdService,
  SystemdServiceOptions,
  SystemdServiceStatus,
} from '../service-host/systemd-service-contract';
export {
  type CheckSystemdTimerPairOptions,
  checkSystemdTimerPair,
  type InstallSystemdTimerPairOptions,
  installSystemdTimerPair,
  type SystemdTimerPairCheckResult,
  type SystemdTimerPairInstallResult,
} from '../service-host/systemd-timer';
export {
  renderSystemdTimerUnit,
  type SystemdTimerUnitConfig,
  SystemdTimerUnitConfigSchema,
} from '../service-host/systemd-timer-render';
