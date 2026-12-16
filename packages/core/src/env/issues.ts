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
