/** `createBoundedAdmission`, for a program that needs nothing else of `stitchkit/application`. */
export {
  type BoundedAdmission,
  type BoundedAdmissionClock,
  type BoundedAdmissionConfig,
  type BoundedAdmissionDrainOptions,
  type BoundedAdmissionDrainResult,
  type BoundedAdmissionForceResult,
  type BoundedAdmissionLeaseResult,
  BoundedAdmissionRefusalError,
  type BoundedAdmissionRefusedResult,
  type BoundedAdmissionResult,
  type BoundedOperationLease,
  type BoundedOperationRunContext,
  type BoundedOperationRunOptions,
  BoundedOperationWaitError,
  createBoundedAdmission,
} from '../../application/admission';
export type {
  BoundedAdmissionPerKeyLimitResolver,
  BoundedAdmissionPerKeyLimits,
  BoundedAdmissionPolicy,
  BoundedAdmissionRefusalReason,
  BoundedAdmissionSnapshot,
  BoundedAdmissionState,
  BoundedRateBudget,
} from '../../application/admission-schema';
