import {
  type DefinedErrors,
  defineErrors,
  type ErrorVocabularyCode,
} from '../contract/errors-factory';

// None of them goes away when the same call is made again.
const retryable = false;

const definitions = {
  /** The caller is not a process of the user this service runs as, or nobody can tell who it is. */
  PROGRAM_CALLER_REFUSED: {
    status: 403,
    retryable,
    message: 'Only a program of the same user may ask this',
  },
  /** No action and no question has a picture with this digest. */
  PROGRAM_PICTURE_GONE: { status: 404, retryable, message: 'There is no such picture' },
  /** The sound is gone, or the program has none. */
  PROGRAM_SOUND_GONE: { status: 404, retryable, message: 'There is no such sound' },
  /** The permission that was chosen is not one that was offered. */
  PROGRAM_GRANT_REFUSED: {
    status: 422,
    retryable,
    message: 'That permission is not offered',
  },
  /** The question is gone, or is one that a phone may not answer. */
  PROGRAM_ASK_NOT_SIGNABLE: {
    status: 409,
    retryable,
    message: 'A phone cannot answer this question',
  },
} as const;

/** Why a program did not answer its host. What the owner said is never an error. */
export const programHostErrors: DefinedErrors<typeof definitions> =
  defineErrors(definitions);

/** Why a program did not answer its host. */
export type ProgramHostErrorCode = ErrorVocabularyCode<typeof definitions>;
