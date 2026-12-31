/**
 * macOS service-host primitives: fail-closed Developer ID code signing and
 * verification (including inside-out multi-component `.app` signing, entitlements
 * isolation audits, and atomic signed `.dmg` packaging), hardened C11 `.app`
 * launcher generation/compilation, Apple squircle `AppIcon.icns` generation,
 * atomic signed `.app` bundle installation with rollback, LaunchServices
 * (`lsregister`) registration and cleanup, and macOS TCC responsibility inspection.
 */

export { PS_PATH } from '../../internal/process-identity';
export {
  type BuildMacosAppOptions,
  type BuiltMacosApp,
  buildMacosApp,
  type MacosAppHelper,
  type MacosBuiltProgram,
  type MacosLauncherProgram,
} from '../../service-host/macos/app-build';
export {
  MacosAppError,
  type MacosAppErrorCode,
} from '../../service-host/macos/app-error';
export type { MacosAppExtension } from '../../service-host/macos/app-extension';
export {
  type InstalledMacosApp,
  type InstallMacosAppOptions,
  inspectMacosApp,
  installMacosApp,
  type MacosAppPlace,
  type MacosAppStatus,
  uninstallMacosApp,
} from '../../service-host/macos/app-install';
export {
  type MacosAppPausePartOptions,
  macosAppPart,
} from '../../service-host/macos/app-pause';
export {
  createDefaultMacosBundleHostAdapter,
  type EnsureSignedBundleOptions,
  type EnsureSignedBundleResult,
  ensureSignedBundle,
  type MacosBundleHostAdapter,
} from '../../service-host/macos/bundle';
export {
  BUNDLE_SPEC_DIGEST_PLIST_KEY,
  computeBundleSpecDigest,
  type MacosBundleDigestInput,
  type MacosBundleInfoPlistConfig,
  MacosBundleInfoPlistConfigSchema,
  renderBundleInfoPlist,
} from '../../service-host/macos/bundle-plist';
export {
  type SignMultiComponentAppBundleOptions,
  type SignMultiComponentAppBundleResult,
  signMultiComponentAppBundle,
  type VerifyMultiComponentAppBundleOptions,
  type VerifyMultiComponentAppBundleResult,
  verifyMultiComponentAppBundle,
} from '../../service-host/macos/bundle-sign';
export type {
  AppBundleComponentSmoke,
  AppBundleSigningComponent,
  SignedAppBundleComponentResult,
} from '../../service-host/macos/bundle-sign-plan';
export {
  MACOS_BUNDLE_RECOVERY_MARKER,
  MacosBundleInstallError,
  type MacosBundleInstallErrorCode,
  type MacosBundleStagingRoot,
  type ResolveMacosBundleStagingRootOptions,
  resolveMacosBundleStagingRoot,
} from '../../service-host/macos/bundle-staging';
export {
  type ReplaceAppBundleOptions,
  type ReplaceAppBundlePhase,
  type ReplaceAppBundleResult,
  replaceAppBundle,
} from '../../service-host/macos/bundle-swap';
export {
  createDefaultMacosBundleSwapAdapter,
  type MacosBundleSwapAdapter,
  swapDirectoriesDarwin,
} from '../../service-host/macos/bundle-swap-adapter';
export {
  type DeveloperIdIdentity,
  type FindDeveloperIdsOptions,
  findDeveloperIds,
  MacosCodesignError,
  type MacosCodesignErrorCode,
  parseDeveloperIdsOutput,
  type ResolveSigningIdentityOptions,
  resolveSigningIdentity,
  type SignBundleOptions,
  signBundle,
} from '../../service-host/macos/codesign';
export {
  type ParsedCodesignDetails,
  parseCodesignDetails,
  type VerifiedBundleSignature,
  type VerifySignedBundleOptions,
  verifySignedBundle,
} from '../../service-host/macos/codesign-verify';
export {
  type BuildSignedDmgOptions,
  type BuildSignedDmgResult,
  buildSignedDmg,
  MACOS_DMG_FORMATS,
  MacosDmgError,
  type MacosDmgErrorCode,
  type MacosDmgFormat,
  type VerifiedDmgSignature,
  type VerifySignedDmgOptions,
  verifySignedDmg,
} from '../../service-host/macos/dmg';
export type { MacosDmgWindow } from '../../service-host/macos/dmg-window';
export {
  DEFAULT_FORBIDDEN_MACOS_ENTITLEMENTS,
  type ReadSignedEntitlementsOptions,
  readSignedEntitlements,
} from '../../service-host/macos/entitlements';
export {
  type CodesignEntitlementValue,
  parseCodesignEntitlements,
} from '../../service-host/macos/entitlements-xml';
export {
  APPLE_ICON_CANVAS_PX,
  APPLE_ICON_CORNER_RADIUS_PX,
  APPLE_ICON_INSET_PX,
  APPLE_ICON_TILE_PX,
  APPLE_ICONSET_SLOTS,
  type AppleIconsetSlot,
  assertSafeSvg,
  assertValidIcnsBytes,
  type GenerateAppIconIcnsOptions,
  type GenerateAppIconIcnsResult,
  generateAppIconIcns,
  MacosIconError,
  type MacosIconErrorCode,
  type MacosIconSource,
  MacosIconSourceSchema,
  type RenderAppleSquircleSvgOptions,
  renderAppleSquircleSvg,
} from '../../service-host/macos/icon';
export {
  createLsregisterDumpParser,
  DEFAULT_LSREGISTER_DUMP_MAX_BYTES,
  DEFAULT_MAX_UNREGISTRATIONS,
  type ForgetBuildTreeOptions,
  type ForgetRegistrationResult,
  type ForgetStaleRegistrationsOptions,
  type ForgetStaleRegistrationsResult,
  forgetBuildTree,
  forgetRegistration,
  forgetStaleRegistrations,
  isHostLaunchServicesDisabled,
  KLS_APPLICATION_NOT_FOUND_ERR,
  type LaunchServicesBundleOptions,
  LSREGISTER_PATH,
  type LsregisterBundleRecord,
  MACOS_DISABLE_LSREGISTER_ENV,
  MacosLaunchServicesError,
  type MacosLaunchServicesErrorCode,
  parseLsregisterDump,
  registerBundle,
  type ScanLsregisterDumpOptions,
  scanLsregisterDump,
} from '../../service-host/macos/launch-services';
export {
  type CompileMacosLauncherOptions,
  type CompileMacosLauncherResult,
  compileMacosLauncher,
  LAUNCHER_EXIT_NOT_LAUNCHD,
  type MacosLauncherConfig,
  MacosLauncherConfigSchema,
  MacosLauncherError,
  type MacosLauncherErrorCode,
  renderMacosLauncherSource,
} from '../../service-host/macos/launcher';
export type { MacosLauncherCommands } from '../../service-host/macos/launcher-job';
export { LAUNCHER_EXIT_FOREIGN_PROGRAM } from '../../service-host/macos/launcher-source';
export {
  type KeepMacosAppLiveOptions,
  keepMacosAppLive,
  type MacosInstalledApp,
  type MacosInstalledLiveEvent,
} from '../../service-host/macos/live/installed';
export {
  type MacosLiveApp,
  type MacosLiveEvent,
  type RunMacosAppLiveOptions,
  runMacosAppLive,
} from '../../service-host/macos/live/session';
export {
  type NotarizedMacosApp,
  type NotarizeMacosAppOptions,
  type NotaryCredentials,
  notarizeMacosApp,
} from '../../service-host/macos/notarize';
export {
  createMacosOwnerAsks,
  type MacosOwnerAsks,
  type MacosOwnerAsksOptions,
  type MacosOwnerDecision,
  type MacosOwnerPhoneOptions,
  type MacosOwnerQuestion,
} from '../../service-host/macos/owner/owner-asks';
export type { MacosOwnerPhoneQuestion } from '../../service-host/macos/owner/owner-challenges';
export type { MacosOwnerPhone } from '../../service-host/macos/owner/owner-phone';
export {
  type VerifiedPeerApp,
  type VerifyPeerAppOptions,
  verifyPeerApp,
} from '../../service-host/macos/peer-app';
export {
  type InstallMacosProgramOptions,
  installMacosProgram,
} from '../../service-host/macos/program-install';
export {
  collectProcessSubtreePids,
  createDefaultMacosResponsibilityAdapter,
  type InspectResponsibleProcessOptions,
  inspectResponsibleProcess,
  isExecutableInsideBundle,
  type MacosResponsibilityAdapter,
  type MacosResponsibilityReason,
  type MacosResponsibilityStatus,
  type PsProcessEntry,
  parsePsPidPpidTable,
  type ResponsibleProcessInspection,
  type SubtreeResponsibilityVerification,
  type VerifyProcessSubtreeResponsibilityOptions,
  verifyProcessSubtreeResponsibility,
} from '../../service-host/macos/responsibility';
export {
  CLANG_PATH,
  CODESIGN_PATH,
  canonicalizeMacosPath,
  createDefaultMacosCommandRunner,
  HDIUTIL_PATH,
  ICONUTIL_PATH,
  isPathWithinDirectory,
  type MacosCommandOptions,
  type MacosCommandResult,
  type MacosCommandRunner,
  normalizeMacosSyntheticPath,
  OSASCRIPT_PATH,
  SECURITY_PATH,
  SIPS_PATH,
} from '../../service-host/macos/runner';
export { createMacosService } from '../../service-host/macos/service';
export type {
  MacosEarlierProgram,
  MacosScheduledServiceOptions,
  MacosService,
  MacosServiceApp,
  MacosServiceOptions,
  MacosServiceSchedule,
  MacosServiceStatus,
} from '../../service-host/macos/service-options';
export { macosServiceAppPath } from '../../service-host/macos/service-place';
export {
  findMacosWindowItem,
  type MacosWindowItem,
} from '../../service-host/macos/show/named-item';
export {
  type AskMacosWindowOptions,
  askMacosWindow,
} from '../../service-host/macos/show/open-app';
export {
  createMacosWindowAsks,
  type MacosWindowAsk,
  type MacosWindowAsks,
  type MacosWindowAsksOptions,
  type MacosWindowShown,
  type MacosWindowTold,
} from '../../service-host/macos/show/window-asks';
export {
  type MacosSignature,
  readMacosSignature,
} from '../../service-host/macos/signature';
export {
  type BuildSwiftProgramOptions,
  buildSwiftProgram,
  type MacosArchitecture,
  type MacosSwiftProgram,
} from '../../service-host/macos/swift-program';
export type { PlistValue } from '../../service-host/plist-xml';
