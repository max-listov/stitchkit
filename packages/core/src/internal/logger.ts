/**
 * Minimal structured logger shared by browser-safe and server entrypoints.
 *
 * `Data` is what a call may pass after the message. A sink receives fields;
 * a logger that sanitises what it is given — `createBoundedLogger`,
 * `createJsonLogger` — accepts `unknown`, so `catch (error) { log.error('…', error) }`
 * needs no cast and the error is written, not dropped.
 */
export interface StitchLogger<Data = Record<string, unknown>> {
  info(msg: string, data?: Data): void;
  warn(msg: string, data?: Data): void;
  error(msg: string, data?: Data): void;
  debug(msg: string, data?: Data): void;
}
