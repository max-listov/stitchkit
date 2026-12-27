/** Why building, installing or running a macOS app was refused. */
export type MacosAppErrorCode =
  /** An option cannot be used as written. */
  | 'INVALID_CONFIG'
  /** A system command failed; its own words are in the message. */
  | 'COMMAND_FAILED'
  /** The compiler did not run: the queue for heavy runs on this machine gave it no place. */
  | 'BUILD_NOT_STARTED'
  /** Another product's app or service stands in this place. Nothing was changed. */
  | 'FOREIGN_OWNER'
  /** The home directory is not the one of this account, so its launchd is not touched. */
  | 'FOREIGN_HOME'
  /** Only root may do this: the service or the app belongs to the whole machine. Nothing was changed. */
  | 'ROOT_REQUIRED'
  /** The running app did not quit in time. Nothing was replaced. */
  | 'STILL_RUNNING'
  | 'NOT_INSTALLED'
  /** There is nothing to install: no file at `source`, or this program was built without it. */
  | 'SOURCE_MISSING'
  /** The service was started and did not stay running, or did not become ready. */
  | 'NOT_READY'
  /** Apple checked the app and did not accept it. */
  | 'NOTARIZATION_REFUSED'
  /** Apple did not answer in time and goes on checking; sending the app again starts anew. */
  | 'NOTARIZATION_PENDING';

/**
 * A refusal of `buildMacosApp`, `notarizeMacosApp`, `installMacosApp` or `createMacosService`.
 */
export class MacosAppError extends Error {
  readonly code: MacosAppErrorCode;
  /**
   * With `FOREIGN_OWNER`, who stands there: the program of the other service, or its
   * `installation` when only that differs; for an app, its bundle identifier. Absent when the app
   * names none.
   */
  readonly owner: string | undefined;
  /** What Apple calls the submission, with `NOTARIZATION_REFUSED` and `NOTARIZATION_PENDING`. */
  readonly submissionId: string | undefined;
  /**
   * With `NOT_READY` of a service that ran before, whether that one is in its place again. Absent
   * when there was no other build to go back to.
   */
  readonly earlierIsBack: boolean | undefined;

  constructor(
    code: MacosAppErrorCode,
    message: string,
    options: ErrorOptions & {
      owner?: string;
      submissionId?: string;
      earlierIsBack?: boolean;
    } = {},
  ) {
    const { owner, submissionId, earlierIsBack, ...cause } = options;
    super(message, cause);
    this.name = 'MacosAppError';
    this.code = code;
    this.owner = owner;
    this.submissionId = submissionId;
    this.earlierIsBack = earlierIsBack;
  }
}
