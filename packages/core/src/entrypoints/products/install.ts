/**
 * Install, update and read products that release by the contract of `stitchkit/products`, on this
 * machine or on one the application can reach: a plan that changes nothing, an application of
 * exactly that plan, and a state read from the machine. Bun or Node on macOS and Linux.
 */

export type { BunLocation } from '../../products/bun-release';
export {
  createProductInstaller,
  type ProductApplyOptions,
  type ProductInstaller,
  type ProductInstallerOptions,
  type ProductPlanOptions,
  type ProductStatusOptions,
} from '../../products/installer';
export {
  createLocalProductMachine,
  type LocalProductMachineOptions,
  type ProductMachine,
  type ProductMachineCommand,
} from '../../products/machine';
export type { InstallableProduct, ProductInstallRequest } from '../../products/planner';
export {
  type ProgramPlace,
  type ProgramRegistered,
  type ProgramUnregistered,
  registerProgram,
  unregisterProgram,
} from '../../products/registry';
export {
  createProductUpdates,
  type ProductUpdateEvent,
  type ProductUpdateRecordFile,
  type ProductUpdates,
  type ProductUpdatesOptions,
  productUpdateRecordFile,
  type WaitingProductUpdate,
} from '../../products/updates';
