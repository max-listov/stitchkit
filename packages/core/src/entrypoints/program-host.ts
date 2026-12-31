/**
 * `stitchkit/program-host` — what a program and its host say to each other: a program in which agents
 * work tells what they do there, what they ask their person for and what it brings into a conversation,
 * and the host shows it. The schemas of both sides, the operations, and `createProgramHost`, which
 * answers for the program. It loads in a browser too; brings `zod`. → ADR 0438.
 */
export {
  lenientProgramAnswers,
  type ProgramAsk,
  ProgramAskSchema,
  type ProgramEntry,
  ProgramEntrySchema,
  type ProgramPermission,
  ProgramPermissionSchema,
  type ProgramResult,
  ProgramResultSchema,
  type ProgramWaiting,
  ProgramWaitingSchema,
  strictProgramAnswers,
} from '../program-host/activity';
export {
  type Brought,
  type BroughtAction,
  BroughtActionSchema,
  type BroughtAttachment,
  BroughtAttachmentSchema,
  type BroughtCard,
  BroughtCardSchema,
  BroughtInputSchema,
  type BroughtMessage,
  BroughtMessageSchema,
  type BroughtMessages,
  BroughtMessagesSchema,
  type BroughtOpen,
  BroughtOpenSchema,
  type BroughtPart,
  BroughtPartSchema,
  type BroughtRecord,
  BroughtRecordSchema,
  BroughtSchema,
  type BroughtWords,
  BroughtWordsSchema,
  picturesOf,
  placeOf,
} from '../program-host/brought';
export {
  type ProgramConversation,
  ProgramConversationSchema,
  type ProgramDecided,
  ProgramDecidedSchema,
  type ProgramDecideInput,
  ProgramDecideInputSchema,
  type ProgramDecision,
  ProgramDecisionSchema,
  type ProgramListInput,
  ProgramListInputSchema,
  type ProgramPicture,
  ProgramPictureSchema,
  ProgramRevokedSchema,
  ProgramShownSchema,
  type ProgramSound,
  ProgramSoundSchema,
  programActivityEndpoints,
  programAskEndpoints,
  programPermissionEndpoints,
} from '../program-host/contract';
export { type ProgramSession, resolveConversationId } from '../program-host/conversation';
export {
  type ProgramDeclaration,
  ProgramDeclarationSchema,
} from '../program-host/declaration';
export { type ProgramHostErrorCode, programHostErrors } from '../program-host/errors';
export {
  type ProgramGrantChoice,
  ProgramGrantChoiceSchema,
  type ProgramGrantOffer,
  ProgramGrantOfferSchema,
  programGrantProblem,
} from '../program-host/grant';
export {
  createProgramHost,
  type ProgramAnswer,
  type ProgramCall,
  type ProgramConfirmation,
  type ProgramHost,
  type ProgramHostAsks,
  type ProgramHostConfig,
  type ProgramHostPermissions,
  type ProgramOpenAsk,
  type ProgramPage,
  type ProgramState,
} from '../program-host/host';
export type { ProgramOwner, ProgramOwnerQuestion } from '../program-host/owner-asking';
export {
  type ProgramId,
  ProgramIdSchema,
  type ProgramWords,
  ProgramWordsSchema,
} from '../program-host/values';
