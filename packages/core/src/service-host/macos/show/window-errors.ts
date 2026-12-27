import {
  type DefinedErrors,
  defineErrors,
  type ErrorVocabularyCode,
} from '../../../contract/errors-factory';

// Only a person can close a sheet, only the app can start to listen, and only who asks can name a thing.
const retryable = false;

const definitions = {
  /** No app listens. */
  APP_NOT_OPEN: { status: 503, retryable },
  /** The app listens, or was started, and did not answer in time. */
  APP_SILENT: { status: 504, retryable },
  /** macOS did not start the app. */
  APP_NOT_STARTED: { status: 500, retryable },
  /** A person fills in a sheet of the window, so nothing was changed. */
  WINDOW_BUSY: { status: 409, retryable },
  /** The window shows something else than it was asked for. */
  WINDOW_ELSEWHERE: { status: 409, retryable },
  /** The screen shows one of several things, and none was named. */
  ITEM_NEEDED: { status: 400, retryable },
  ITEM_NOT_FOUND: { status: 404, retryable },
  /** The name fits several things. */
  ITEM_NOT_CLEAR: { status: 409, retryable },
} as const;

// The type is named, here and in the contract: left to itself the compiler takes it from the root entry,
// and with it `socket.io-client` into the declarations of a client.
/** Why a place of the window was not shown. The same refusals in the answer of the service and of the command. */
export const macosWindowErrors: DefinedErrors<typeof definitions> =
  defineErrors(definitions);

/** Why a place of the window was not shown. */
export type MacosWindowErrorCode = ErrorVocabularyCode<typeof definitions>;
