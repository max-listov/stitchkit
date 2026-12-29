/**
 * What a service and its Mac app say to each other: a command that shows a person a place in the window,
 * and a question that only the owner may answer. Without the service and the command behind them.
 *
 * `stitchkit/service-host/macos` signs apps and starts processes, and a contract is read by clients too.
 * Everything here is Zod and the contract DSL.
 */
export {
  type MacosOwnerAnswer,
  type MacosOwnerAskState,
  macosOwnerEndpoints,
} from '../../../service-host/macos/owner/owner-contract';
export {
  type MacosOwnerErrorCode,
  macosOwnerErrors,
} from '../../../service-host/macos/owner/owner-errors';
export {
  type MacosOwnerChallenge,
  type MacosOwnerPhoneChallenge,
  type MacosOwnerPhoneCheck,
  type MacosOwnerPhoneDecision,
  type MacosOwnerProof,
  macosOwnerPhoneChallengeSchema,
  macosOwnerPhoneDecisionSchema,
  macosOwnerProofSchema,
  OWNER_PHONE_SIGNED_AS,
} from '../../../service-host/macos/owner/owner-phone-contract';
export {
  defineMacosWindow,
  MACOS_WINDOW_STANDS,
  type MacosWindowOptions,
  type MacosWindowStands,
} from '../../../service-host/macos/show/window-contract';
export {
  type MacosWindowErrorCode,
  macosWindowErrors,
} from '../../../service-host/macos/show/window-errors';
