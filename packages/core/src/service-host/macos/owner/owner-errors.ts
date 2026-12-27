import {
  type DefinedErrors,
  defineErrors,
  type ErrorVocabularyCode,
} from '../../../contract/errors-factory';

// None of them goes away by itself: a person installs, starts or repairs something first.
const retryable = false;

const definitions = {
  /** The app is not installed, so nobody can be asked. */
  OWNER_APP_MISSING: { status: 503, retryable },
  /** The app runs or was started, and does not listen to questions. */
  OWNER_APP_SILENT: { status: 504, retryable },
  /** The caller is not the app at its place, signed by its developer. */
  OWNER_APP_REQUIRED: { status: 403, retryable },
  /** The app heard the question, and macOS could not ask the person. */
  OWNER_NOT_ASKED: { status: 503, retryable },
} as const;

/** Why the owner could not be asked. What the owner answered is never an error. */
export const macosOwnerErrors: DefinedErrors<typeof definitions> =
  defineErrors(definitions);

/** Why the owner could not be asked. */
export type MacosOwnerErrorCode = ErrorVocabularyCode<typeof definitions>;
