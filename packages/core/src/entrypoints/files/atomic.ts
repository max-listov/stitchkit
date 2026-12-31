/** A file replaced in one step, for a program that needs nothing else of `stitchkit/files`. */
export {
  type WriteFileAtomicOptions,
  writeFileAtomic,
  writeFileAtomicSync,
} from '../../internal/atomic-file';
export type { WriteFileAtomicOwner } from '../../internal/atomic-file-owner';
export { AtomicFilePublicationError } from '../../internal/atomic-publication';
export {
  isAtomicStagingName,
  type SweepAtomicStagingOptions,
  sweepAtomicStaging,
} from '../../internal/atomic-staging';
