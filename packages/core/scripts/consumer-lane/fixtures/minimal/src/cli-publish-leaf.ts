// biome-ignore-all assist/source/organizeImports: Each compiler control must remain next to its export.
/**
 * CLI publication is its own evolving leaf (ADR 0245): `stitchkit/cli/publish` exports it with
 * strict peer-free declarations, and the stable `stitchkit/cli` entry does not.
 */
import {
  assertCleanCliSource,
  type CleanCliSourceOptions,
  type CliDistributionRoutesOptions,
  type CliDistributionUnavailableEvent,
  type CliPublicationOptions,
  type CliPublicationPhase,
  type CliPublicationResult,
  type CliShippingInputsChangedOptions,
  type CliShippingVersionOptions,
  cliShippingInputsChanged,
  createCliDistributionRoutes,
  deriveCliVersionFromShippingInputs,
  publishCli,
} from 'stitchkit/cli/publish';
import type { RawRoute } from 'stitchkit/handler';

const publish: (options: CliPublicationOptions) => Promise<CliPublicationResult> = publishCli;
const phase: CliPublicationPhase = 'promote';
const deriveVersion: (options: CliShippingVersionOptions) => Promise<string> =
  deriveCliVersionFromShippingInputs;
const inputsChanged: (options: CliShippingInputsChangedOptions) => Promise<boolean> =
  cliShippingInputsChanged;
const cleanSource: (options: CleanCliSourceOptions) => Promise<string> = assertCleanCliSource;
const distributionRoutes: (options: CliDistributionRoutesOptions) => RawRoute[] =
  createCliDistributionRoutes;
const unavailableEvent: CliDistributionUnavailableEvent = {
  route: 'manifest',
  channel: 'stable',
  reason: 'missing',
};
void publish;
void phase;
void deriveVersion;
void inputsChanged;
void cleanSource;
void distributionRoutes;
void unavailableEvent;

// @ts-expect-error stitchkit/cli no longer exports publishCli; import it from stitchkit/cli/publish.
export { publishCli as stablePublishCli } from 'stitchkit/cli';
// @ts-expect-error stitchkit/cli no longer exports the publication options type.
export type { CliPublicationOptions as StablePublicationOptions } from 'stitchkit/cli';
// @ts-expect-error stitchkit/cli does not export createCliDistributionRoutes; import it from stitchkit/cli/publish.
export { createCliDistributionRoutes as stableRoutes } from 'stitchkit/cli';
// @ts-expect-error stitchkit/cli does not export deriveCliVersionFromShippingInputs; import it from stitchkit/cli/publish.
export { deriveCliVersionFromShippingInputs as stableDeriveVersion } from 'stitchkit/cli';
