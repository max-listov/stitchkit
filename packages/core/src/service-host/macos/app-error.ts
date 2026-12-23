/** Why building, installing or running a macOS app was refused. */
export type MacosAppErrorCode =
  /** An option cannot be used as written. */
  | 'INVALID_CONFIG'
  /** A system command failed; its own words are in the message. */
  | 'COMMAND_FAILED'
  /** Another product's app or service stands in this place. Nothing was changed. */
  | 'FOREIGN_OWNER'
  /** The home directory is not the one of this account, so its launchd is not touched. */
  | 'FOREIGN_HOME'
  /** The running app did not quit in time. Nothing was replaced. */
  | 'STILL_RUNNING'
  | 'NOT_INSTALLED'
  /** The service was started and did not become ready. */
  | 'NOT_READY';

/** A refusal of `buildMacosApp`, `installMacosApp` or `createMacosService`. */
export class MacosAppError extends Error {
  readonly code: MacosAppErrorCode;

  constructor(code: MacosAppErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'MacosAppError';
    this.code = code;
  }
}
