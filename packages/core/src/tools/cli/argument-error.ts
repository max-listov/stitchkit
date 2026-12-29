/** A command line that cannot be read: an unknown option, a missing value, a value of the wrong kind. */
export class CliArgumentError extends Error {
  override name = 'CliArgumentError';
  /** The name of an option that the command does not have, without its dashes and its value. */
  readonly unknownOption: string | undefined;

  /** The message without the value that was given, where the message quotes one. */
  readonly reason: string;

  constructor(
    message: string,
    options?: ErrorOptions & { unknownOption?: string; reason?: string },
  ) {
    super(message, options);
    this.reason = options?.reason ?? message;
    this.unknownOption = options?.unknownOption;
  }
}
