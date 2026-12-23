/**
 * The one report a refused environment produces: every problem at once, each
 * by the variable's name or the file's path and a reason a caller can switch on.
 */

/** Why a variable was refused. */
export type EnvVariableIssueReason =
  | 'missing'
  | 'invalid'
  | 'required-together'
  | 'required-when'
  | 'check'
  | 'server-only';

/** Why an environment file was refused: absent, unreadable, or a line its grammar refuses. */
export type EnvFileIssueReason = 'file-missing' | 'file-unreadable' | 'file-invalid';

/** One problem in the environment: a variable by name, or the file by path. */
export type EnvIssue =
  | {
      readonly reason: EnvVariableIssueReason;
      readonly name: string;
      readonly message: string;
    }
  | {
      readonly reason: EnvFileIssueReason;
      readonly file: string;
      readonly message: string;
    };

/** Cross-copy brand for `EnvError`, surviving duplicate package loads, bundle splits and realms. */
const ENV_ERROR_BRAND = Symbol.for('stitchkit.EnvError');

/**
 * The environment did not satisfy its definition. `issues` lists every problem
 * found in one pass. A secret variable's problem never carries its schema's
 * message; another's has the raw value replaced where the message quotes it,
 * and the Zod error is not kept as a cause.
 */
export class EnvError extends Error {
  override readonly name = 'EnvError';
  readonly issues: readonly EnvIssue[];

  constructor(issues: readonly EnvIssue[], options?: ErrorOptions) {
    super(describeIssues(issues), options);
    this.issues = Object.freeze([...issues]);
    // Non-enumerable own brand — invisible to JSON / spread, survives duplicate module loads.
    Object.defineProperty(this, ENV_ERROR_BRAND, { value: true });
  }

  /** Cross-copy/realm predicate that rejects prototype-delegated fakes (`Object.create`). */
  static is(error: unknown): error is EnvError {
    return (
      typeof error === 'object' && error !== null && Object.hasOwn(error, ENV_ERROR_BRAND)
    );
  }

  /** Brand-backed `instanceof` for `EnvError`; subclasses keep ordinary prototype matching. */
  static [Symbol.hasInstance](value: unknown): boolean {
    // biome-ignore-start lint/complexity/noThisInStatic: subclasses inherit [Symbol.hasInstance] and must keep ordinary prototype matching
    return this === EnvError
      ? EnvError.is(value)
      : Function.prototype[Symbol.hasInstance].call(this, value);
    // biome-ignore-end lint/complexity/noThisInStatic: subclasses inherit [Symbol.hasInstance] and must keep ordinary prototype matching
  }
}

function describeIssues(issues: readonly EnvIssue[]): string {
  const lines = issues.map(
    (issue) => `- ${'name' in issue ? issue.name : issue.file}: ${issue.message}`,
  );
  const count = issues.length === 1 ? '1 problem' : `${issues.length} problems`;
  return `The environment is not valid (${count}):\n${lines.join('\n')}`;
}

/**
 * A validation message with the variable's own value taken out.
 *
 * Zod's own messages name the expected type, not the input, but a schema's
 * author can write one that quotes `issue.input`. A value shorter than three
 * characters is left alone: it occurs in ordinary words, and masking it there
 * would spoil the message without hiding anything.
 */
export function withoutValue(message: string, value: string | undefined): string {
  if (value === undefined || value.length < 3) return message;
  return message.replaceAll(value, '<value>');
}
