/** Why something will not happen, as one line: it stands in a status row or a terminal. */
import type { z } from 'zod';
import { zodIssues } from '../internal/zod-issues';

/** One line of whatever text a machine, a transport or a product gave. */
export function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** The first violation of a schema, and how many more there are. */
export function violation(error: z.ZodError): string {
  const [first, ...rest] = zodIssues(error);
  if (!first) return oneLine(error.message);
  const more = rest.length === 0 ? '' : ` (and ${rest.length} more)`;
  return oneLine(`${first.path}: ${first.message}${more}`);
}
