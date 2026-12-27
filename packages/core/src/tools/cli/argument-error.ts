/** A command line that cannot be read: an unknown option, a missing value, a value of the wrong kind. */
export class CliArgumentError extends Error {
  override name = 'CliArgumentError';
  /** The name of an option that the command does not have, without its dashes and its value. */
  readonly unknownOption: string | undefined;

  constructor(message: string, options?: ErrorOptions & { unknownOption?: string }) {
    super(message, options);
    this.unknownOption = options?.unknownOption;
  }
}
