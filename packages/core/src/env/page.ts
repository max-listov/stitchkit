/**
 * Values a browser reads from the page instead of its bundle.
 *
 * A bundler writes a browser variable into the bundle when it builds, so a
 * bundle built for one place carries that place's values wherever it is
 * started. A `fromPage` variable is read by the server when it serves the
 * page and written into a script that runs before the application's own: the
 * browser gets the values of the place where the page was served, and the
 * bundle holds none.
 */
import { isRecord } from '../internal/typed';

/** The global the page script fills and the browser reads. */
const PAGE_GLOBAL = '__stitchkitEnv';

/**
 * What would end a script element or start an HTML comment inside it (`<`,
 * `>`, `&`), and the line separators an older parser reads as line ends.
 */
const UNSAFE_IN_SCRIPT = /[<>&\u2028\u2029]/g;

function escapeForScript(character: string): string {
  return `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`;
}

/**
 * The script that hands `values` to the page: the body of an inline `<script>`
 * or of a script file. It adds to what an earlier page script left, so two
 * definitions can each write their own.
 */
export function renderPageScript(values: Readonly<Record<string, string>>): string {
  const json = JSON.stringify(values).replace(UNSAFE_IN_SCRIPT, escapeForScript);
  return `Object.assign(globalThis.${PAGE_GLOBAL}||(globalThis.${PAGE_GLOBAL}={}),${json});`;
}

/** What the page scripts left, or `undefined` when none ran on this page. */
export function deliveredPageValues(): Readonly<Record<string, unknown>> | undefined {
  const values: unknown = Reflect.get(globalThis, PAGE_GLOBAL);
  return isRecord(values) ? values : undefined;
}
