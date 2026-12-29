/**
 * A refusal of `buildBunProgram`. `INVALID_CONFIG`: an option cannot be used as written.
 * `COMPILE_FAILED`: Bun did not compile the program, and its own words are in the message. `CANCELLED`:
 * `signal` stopped it, and its reason is the `cause`. `TIMEOUT`: it took longer than `timeoutMs`. What signing
 * refuses on a Mac is a `MacosAppError` or a `MacosCodesignError`.
 */
export class BunProgramError extends Error {
  readonly code: 'INVALID_CONFIG' | 'COMPILE_FAILED' | 'CANCELLED' | 'TIMEOUT';

  constructor(code: BunProgramError['code'], message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'BunProgramError';
    this.code = code;
  }
}
