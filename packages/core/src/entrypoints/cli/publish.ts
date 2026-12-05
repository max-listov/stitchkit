/**
 * `stitchkit/cli/publish` — publishing and serving a CLI distribution. Evolving.
 *
 * `publishCli` writes a complete, verified version of an application's CLI binaries into a
 * local distribution directory and moves the public manifest last. `deriveCliVersionFromShippingInputs`,
 * `cliShippingInputsChanged` and `assertCleanCliSource` derive deterministic versions from git
 * shipping-input history and verify clean source roots. `createCliDistributionRoutes` builds
 * portable `RawRoute[]` handlers serving verified channel manifests, immutable assets and the
 * shell installer. This entrypoint is artifact publication and HTTP serving infrastructure
 * and is not held to the stable promise of `stitchkit/cli` (ADR 0245). The wire contract —
 * the manifest, signatures, installer and updater — stays in `stitchkit/cli`.
 *
 * ```ts
 * import { createCliDistributionRoutes, deriveCliVersionFromShippingInputs, publishCli } from 'stitchkit/cli/publish';
 * const version = await deriveCliVersionFromShippingInputs({ repository, commit, packageJsonPath: 'packages/cli/package.json', shippingPaths: ['packages/cli', 'bun.lock'] });
 * const result = await publishCli({ storageRoot, name, version, commit, baseUrl, targets, admit, build });
 * const routes = createCliDistributionRoutes({ root, name, trust });
 * ```
 */

export {
  CLI_DISTRIBUTION_UNPUBLISHED_RESPONSE,
  type CliDistributionDeltasOptions,
  type CliDistributionRoutesOptions,
  type CliDistributionUnavailableEvent,
  type CliDistributionUnpublishedResponse,
  isCliDistributionUnpublishedResponse,
} from '../../tools/cli/distribution-config';
export { createCliDistributionRoutes } from '../../tools/cli/distribution-routes';
export {
  type CliPublicationOptions,
  type CliPublicationPhase,
  type CliPublicationResult,
  publishCli,
} from '../../tools/cli/publication';
export {
  assertCleanCliSource,
  type CleanCliSourceOptions,
  type CliShippingInputsChangedOptions,
  type CliShippingVersionOptions,
  cliShippingInputsChanged,
  deriveCliVersionFromShippingInputs,
} from '../../tools/cli/publication-source';
