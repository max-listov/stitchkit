/**
 * The journal record rendered for a developer's terminal: local time, a
 * coloured level label, the message, then one field per line — an error with
 * its name, message, stack frames and cause chain, the way `pino-pretty` showed
 * it. The same sanitised record the JSON line carries; only the rendering
 * differs, so a secret masked in production is masked here too. Text from
 * the record — the message, keys, values, stack frames — has its control
 * characters escaped: a logged value cannot drive the terminal.
 */
import type { StitchLogger } from '../internal/logger';
import { ANSI, escapeTerminalControls, terminalTime } from '../internal/terminal';
import { isRecord } from '../internal/typed';

const LABELS: Readonly<Record<keyof StitchLogger, string>> = {
  debug: `${ANSI.gray}DEBUG${ANSI.reset}`,
  info: `${ANSI.green}INFO${ANSI.reset}`,
  warn: `${ANSI.yellow}WARN${ANSI.reset}`,
  error: `${ANSI.red}ERROR${ANSI.reset}`,
};

/** The fields the head line already shows. */
const HEAD = new Set(['level', 'time', 'msg']);
/** What the error branch of `redact` writes itself; the rest of an error are its own fields. */
const ERROR_CORE = new Set(['_type', 'name', 'message', 'stack', 'cause']);
/** A value whose compact JSON fits stays on its key's line. */
const INLINE_WIDTH = 80;

function clock(time: unknown): string {
  const date = new Date(typeof time === 'number' ? time : Number.NaN);
  return Number.isNaN(date.getTime()) ? '--:--:--.---' : terminalTime(date);
}

const text = (value: unknown): string => escapeTerminalControls(String(value));

function key(name: string): string {
  return `${ANSI.cyan}${text(name)}${ANSI.reset}`;
}

function errorLines(
  name: string,
  error: Record<string, unknown>,
  indent: string,
): string[] {
  const title = text(`${String(error.name)}: ${String(error.message)}`);
  const lines = [`${indent}${key(name)}: ${ANSI.red}${title}${ANSI.reset}`];
  if (typeof error.stack === 'string') {
    for (const frame of text(error.stack).split('\n')) {
      const trimmed = frame.trim();
      if (trimmed !== '' && trimmed !== title)
        lines.push(`${indent}  ${ANSI.gray}${trimmed}${ANSI.reset}`);
    }
  }
  for (const [field, value] of Object.entries(error)) {
    if (ERROR_CORE.has(field)) continue;
    if (field === 'errors' && Array.isArray(value) && value.length > 0) {
      lines.push(`${indent}  ${key(field)}:`);
      for (const [index, item] of value.entries()) {
        lines.push(...fieldLines(`[${index}]`, item, `${indent}    `));
      }
    } else {
      lines.push(...fieldLines(field, value, `${indent}  `));
    }
  }
  if (error.cause !== undefined)
    lines.push(...fieldLines('cause', error.cause, `${indent}  `));
  return lines;
}

function fieldLines(name: string, value: unknown, indent: string): string[] {
  if (isRecord(value) && value._type === 'error') return errorLines(name, value, indent);
  if (typeof value === 'string') {
    const [first, ...rest] = text(value).split('\n');
    return [
      `${indent}${key(name)}: ${first}`,
      ...rest.map((line) => `${indent}  ${line}`),
    ];
  }
  const compact = JSON.stringify(value) ?? String(value);
  if (compact.length <= INLINE_WIDTH || !isRecord(value)) {
    return [`${indent}${key(name)}: ${compact}`];
  }
  const lines = [`${indent}${key(name)}:`];
  for (const [field, nested] of Object.entries(value)) {
    lines.push(...fieldLines(field, nested, `${indent}  `));
  }
  return lines;
}

/** One record as coloured text — the head line, then its fields indented below it. */
export function prettyLine(
  level: keyof StitchLogger,
  record: Record<string, unknown>,
): string {
  const head = `${ANSI.gray}${clock(record.time)}${ANSI.reset} ${LABELS[level]} ${text(record.msg)}`;
  const lines = [head];
  for (const [name, value] of Object.entries(record)) {
    if (!HEAD.has(name)) lines.push(...fieldLines(name, value, '    '));
  }
  return lines.join('\n');
}
