/**
 * The grammar of an environment file: one strict reading, the same in every runtime.
 *
 * `dotenv`, Bun's `parseEnv` and Node's `parseEnv` agree on plain lines and
 * disagree on the rest — an escaped quote, text after a closing quote, a `#`
 * inside an unquoted value, a line without `=`. A password read differently
 * by two launchers is a defect nobody sees, so a line the readers disagree on
 * is refused with its number, never guessed. A refusal names the line, not
 * its text: the text may be a secret.
 */

import { ENVIRONMENT_VARIABLE_NAME } from '../internal/environment-variable-name';

/**
 * `NAME=value`, optionally after `export `, with blanks around `=`. A blank is
 * a space or a tab only: the parsers disagree on every other kind.
 */
const ASSIGNMENT = /^(export +)?([^= \t]*)[ \t]*=([ \t]*)(.*)$/;
/** Whitespace that is not a space or a tab — a no-break space, a form feed, a lone carriage return. */
const OTHER_WHITESPACE = /[^\S \t]/;
/** Leading and trailing blanks. */
const LEADING_BLANKS = /^[ \t]+/;
const TRAILING_BLANKS = /[ \t]+$/;
/** What may follow a closing quote: blanks, then a comment. */
const AFTER_QUOTE = /^[ \t]*(?:#.*)?$/;

/** The file's assignments, or the first line that cannot be read one way only. */
export type EnvFileParse =
  | { readonly ok: true; readonly values: Readonly<Record<string, string>> }
  | { readonly ok: false; readonly line: number; readonly message: string };

interface Cursor {
  readonly lines: readonly string[];
  index: number;
}

/** Leaves the parse at the first refused line; caught in `parseAssignments`, never seen outside. */
class GrammarRefusal extends Error {
  constructor(
    readonly line: number,
    message: string,
  ) {
    super(message);
  }
}

function refuse(line: number, message: string): never {
  throw new GrammarRefusal(line, message);
}

/** A quoted value that may span lines; `cursor.index` ends on the line holding the closing quote. */
function quoted(cursor: Cursor, start: string, quote: "'" | '"'): string {
  const opened = cursor.index + 1;
  let text = start;
  let value = '';
  for (;;) {
    for (let at = 0; at < text.length; at += 1) {
      const char = text[at];
      if (char === quote) {
        // Bun reads a backslash before the closing single quote as escaping it.
        if (quote === "'" && text[at - 1] === '\\') {
          refuse(
            cursor.index + 1,
            'a backslash before a single quote is read differently',
          );
        }
        if (!AFTER_QUOTE.test(text.slice(at + 1))) {
          refuse(cursor.index + 1, 'text follows the closing quote');
        }
        return value;
      }
      if (quote === '"' && char === '\\') {
        if (text[at + 1] !== 'n') {
          refuse(
            cursor.index + 1,
            'a double-quoted value takes no escape but \\n; use single quotes',
          );
        }
        value += '\n';
        at += 1;
        continue;
      }
      value += char;
    }
    cursor.index += 1;
    const next = cursor.lines[cursor.index];
    if (next === undefined) refuse(opened, 'the quote opened here is never closed');
    value += '\n';
    text = next;
  }
}

function unquoted(line: number, rest: string): string {
  const comment = rest.search(/[ \t]#/);
  const value = (comment === -1 ? rest : rest.slice(0, comment)).replace(
    TRAILING_BLANKS,
    '',
  );
  if (value.includes('#')) refuse(line, 'quote a value that contains #');
  return value;
}

function assignedValue(cursor: Cursor, rest: string): string {
  const line = cursor.index + 1;
  const first = rest[0];
  if (first === "'" || first === '"') return quoted(cursor, rest.slice(1), first);
  if (first === '`')
    refuse(line, 'backtick quotes are not read; use single or double quotes');
  return unquoted(line, rest);
}

/** Read the text of an environment file. Blank lines and `#` comments are skipped; every other line assigns. */
export function parseAssignments(text: string): EnvFileParse {
  const cursor: Cursor = { lines: text.split(/\r?\n/), index: 0 };
  const values: Record<string, string> = {};
  const firstLine = new Map<string, number>();
  const unclear = cursor.lines.findIndex((line) => OTHER_WHITESPACE.test(line));
  if (unclear !== -1) {
    return {
      ok: false,
      line: unclear + 1,
      message:
        'holds whitespace other than a space or a tab, which the parsers read differently',
    };
  }
  try {
    for (; cursor.index < cursor.lines.length; cursor.index += 1) {
      const line = cursor.index + 1;
      // Only the start is trimmed: the end of a line may be inside an opening quote.
      const raw = cursor.lines[cursor.index] ?? '';
      const text = raw.replace(LEADING_BLANKS, '');
      if (text.replace(TRAILING_BLANKS, '') === '') continue;
      if (text.startsWith('#')) {
        // Node reads an indented comment after an empty value as an assignment.
        if (text !== raw) refuse(line, 'a comment starts at the beginning of its line');
        continue;
      }
      const match = ASSIGNMENT.exec(text);
      if (!match) refuse(line, 'is not NAME=value');
      const [, exported, name = '', blanks = '', rest = ''] = match;
      if (!ENVIRONMENT_VARIABLE_NAME.test(name))
        refuse(line, 'the name before = is not a variable name');
      // One parser makes it a variable, another the object's prototype.
      if (name === '__proto__') refuse(line, '__proto__ is not a variable name');
      const earlier = firstLine.get(name);
      if (earlier !== undefined)
        refuse(line, `${name} is already set on line ${earlier}`);
      firstLine.set(name, line);
      // Node takes the next line as the value of `NAME= ` and the name of `export NAME=` as `export NAME`.
      if (rest === '' && blanks !== '') refuse(line, 'an empty value has blanks after =');
      const value = assignedValue(cursor, rest);
      if (exported !== undefined && value === '')
        refuse(line, 'an exported variable has no value');
      values[name] = value;
    }
  } catch (error) {
    if (error instanceof GrammarRefusal) {
      return { ok: false, line: error.line, message: error.message };
    }
    throw error;
  }
  return { ok: true, values };
}
