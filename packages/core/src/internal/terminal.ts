/**
 * What a line written for a developer's terminal is made of: the time it
 * carries and the colours it uses. The request log (`server/logger.ts`) and the
 * journal's pretty rendering (`observability/pretty-line.ts`) both draw with
 * these, so the two kinds of line in one terminal read alike.
 */

/** ANSI colour sequences, each closed by `reset`. */
export const ANSI = {
  reset: '\x1b[0m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  gray: '\x1b[90m',
} as const;

/** Local wall-clock time of `date` as `HH:MM:SS.mmm`. */
export function terminalTime(date: Date): string {
  const time = date.toLocaleTimeString('en-US', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  return `${time}.${date.getMilliseconds().toString().padStart(3, '0')}`;
}

/**
 * `text` safe to print: every C0 control but a newline and a tab, DEL and every
 * C1 control (`0x9b` opens a CSI sequence on some terminals) is written as
 * `\xHH`, so a value cannot move the cursor, clear the screen or set the
 * window title — and what it held stays readable. A char-code walk, not a
 * regex: a control-character class in the source is fragile to bundle.
 */
export function escapeTerminalControls(text: string): string {
  let out = '';
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    const control =
      (code <= 0x1f && code !== 0x0a && code !== 0x09) || (code >= 0x7f && code <= 0x9f);
    out += control ? `\\x${code.toString(16).padStart(2, '0')}` : text.charAt(index);
  }
  return out;
}
