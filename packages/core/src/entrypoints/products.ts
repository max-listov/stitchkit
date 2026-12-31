/**
 * The release contract of an installable product and how it describes itself: the signed release
 * manifest, the installer's answer, the brief status, the address and keys of its releases; and
 * what the installer of `stitchkit/products/install` answers. Schemas and constants only — safe in
 * a browser.
 */

export {
  BUN_PRODUCT_ID,
  type ProductDescription,
  ProductDescriptionSchema,
  type ProductSource,
  ProductSourceSchema,
  productCommand,
} from '../products/description';
export {
  PROGRAM_CONTRACT,
  type ProgramRegistration,
  ProgramRegistrationSchema,
} from '../products/registration';
export {
  PRODUCT_INSTALLER_EXIT,
  PRODUCT_RELEASE_FILES,
  PRODUCT_RELEASE_SCHEMA,
  type ProductBriefStatus,
  ProductBriefStatusSchema,
  type ProductBuild,
  ProductBuildSchema,
  type ProductDaemonState,
  ProductDaemonStateSchema,
  ProductIdSchema,
  type ProductInstallReport,
  ProductInstallReportSchema,
  type ProductMcp,
  ProductMcpSchema,
  type ProductReleaseAsset,
  ProductReleaseAssetSchema,
  type ProductReleaseManifest,
  ProductReleaseManifestSchema,
  type ProductRequirement,
  ProductRequirementSchema,
  type ProductServer,
  ProductServerSchema,
  type ProductUpdateLimit,
  ProductUpdateLimitSchema,
  ProductVersionSchema,
  parseProductReleaseSums,
  splitProductReleaseSignatures,
} from '../products/release';
export {
  type PlannedProduct,
  PlannedProductSchema,
  type ProductInstallEvent,
  ProductInstallEventSchema,
  type ProductOutcome,
  ProductOutcomeSchema,
  type ProductPlan,
  ProductPlanSchema,
  type ProductPlanStep,
  ProductPlanStepSchema,
  type ProductRefusalCode,
  ProductRefusalCodeSchema,
  type ProductState,
  ProductStateSchema,
  type ProductStepOutcome,
  ProductStepOutcomeSchema,
} from '../products/result';
export {
  type ProductUpdateRecord,
  ProductUpdateRecordSchema,
} from '../products/update-record';
