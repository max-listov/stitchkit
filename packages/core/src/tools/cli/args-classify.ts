/**
 * Shell grammar classifier shared by `args-scan.ts`, `args-route.ts`, `args-tokens.ts`
 * and `args-framework.ts` (the single-token readers). Leaf module with no cycle back to
 * the scanner.
 */

import { cliFieldOption } from './args-assignment';
import { type FieldInfo, isReservedBoolWord } from './args-fields';
import type { CliResultView } from './args-view';

/**
 * Framework-owned CLI flags parsed out of an invocation:
 * `--json`, `--quiet`, `--help`/`-h`, `--schema`, `--dry-run`, `--wait`,
 * `--wait-timeout`, `--output-dir`, and aggregate/table/sort `--view` flags.
 */
export interface CliFrameworkOptions {
  json: boolean;
  quiet: boolean;
  help: boolean;
  schema: boolean;
  dryRun: boolean;
  wait: boolean;
  waitTimeout?: number;
  outputDir?: string;
  view?: CliResultView;
}

/** Whether the token after a value option is another option rather than its value. */
export function isOptionToken(token: string): boolean {
  return token.startsWith('--') || /^-[A-Za-z](?:=|$)/.test(token);
}

/** Whether a free-standing token is an option rather than a positional. */
export function looksLikeOption(token: string): boolean {
  return token.startsWith('--') || /^-[A-Za-z]/.test(token);
}

const BOOL_OPTIONS = new Set([
  'json',
  'wait',
  'quiet',
  'dry-run',
  'help',
  'schema',
  'ascending',
]);
export const VIEW_OPTIONS = new Set(['count-by', 'sum', 'by', 'top', 'table', 'sort']);
const VALUE_OPTIONS = new Set(['wait-timeout', 'output-dir', ...VIEW_OPTIONS]);
export const RESERVED_CLI_OPTIONS = new Set([...BOOL_OPTIONS, ...VALUE_OPTIONS]);

export interface CliLongOptionToken {
  name: string;
  value?: string;
  inline: boolean;
  globalKind?: 'boolean' | 'value';
}

/** One source of truth for long-option token shape and framework-global ownership. */
export function classifyLongOptionToken(token: string): CliLongOptionToken | undefined {
  if (!token.startsWith('--') || token === '--') return undefined;
  const equals = token.indexOf('=');
  const name = equals >= 0 ? token.slice(2, equals) : token.slice(2);
  return {
    name,
    value: equals >= 0 ? token.slice(equals + 1) : undefined,
    inline: equals >= 0,
    globalKind: BOOL_OPTIONS.has(name)
      ? 'boolean'
      : VALUE_OPTIONS.has(name)
        ? 'value'
        : undefined,
  };
}

export interface CliArgvRoute {
  /**
   * The command the line names. Without a `defaultCommand` a leading help or version token
   * (`help`, `--help`, `-h`, `version`, `--version`) comes back here as written, with
   * `topLevelHelp` and `version` false. With one, `--help`, `-h`, `version` and `--version` set
   * `topLevelHelp` or `version` instead, and `help` stays the command, its filter first in
   * `commandArgv`.
   */
  command?: string;
  commandArgv: string[];
  /** The line names no command and shows the command list; a leading help token: see `command`. */
  topLevelHelp: boolean;
  /** A version request that a `defaultCommand` would otherwise take; see `command`. */
  version: boolean;
  /** `--help <substring>` — narrow the command list instead of printing it whole. */
  helpFilter?: string;
  /** Why the line cannot be routed; `commandArgv` is empty and no command may run. */
  error?: string;
  /**
   * Indices in `commandArgv` before which the tokens were not adjacent on the line — pass it to
   * `parseCliArgs` with `commandArgv`; omitted when empty.
   */
  separatedBefore?: ReadonlySet<number>;
}

/** Options accepted by `routeCliArgv`. */
export interface CliRouteOptions {
  /** Command selected when `argv` has no explicit command or starts with command flags. */
  defaultCommand?: string;
  /** Indices in `argv` already separated from the token before them (`extractCliGlobalOptions`). */
  separatedBefore?: ReadonlySet<number>;
}

const HELP_TOKENS = new Set(['--help', '-h', 'help']);

export function isCliVersionToken(token: string | undefined): boolean {
  return token === '--version' || token === 'version';
}

/**
 * Whether a token stands in option syntax (`-x`, `--name`, `--name=value`): never a command
 * name, so a CLI without a default command refuses it where the command name belongs.
 */
export function isOptionShapedToken(token: string): boolean {
  return token.startsWith('-') && token !== '-';
}

/**
 * Names no command can take: the framework's own tokens, and anything in option syntax —
 * every projection reads a leading option as an option, never as a command.
 */
export function isReservedCliCommandName(name: string): boolean {
  return (
    isOptionShapedToken(name) ||
    name === '--' ||
    HELP_TOKENS.has(name) ||
    isCliVersionToken(name) ||
    classifyLongOptionToken(name)?.globalKind !== undefined
  );
}

/** Whether a leading token requests top-level help (not `--help=false`). */
export function isTopHelpOption(token: string): boolean {
  return (
    token === '--help' ||
    token === '-h' ||
    (token.startsWith('--help=') && !isReservedBoolWord(token.slice('--help='.length)))
  );
}

/** Whether a token after a missing framework value owns itself rather than the value slot. */
export function isOwnLeadingToken(
  token: string | undefined,
  appFields: ReadonlyMap<string, FieldInfo>,
): boolean {
  if (
    token === undefined ||
    token === '--' ||
    isTopHelpOption(token) ||
    isCliVersionToken(token)
  )
    return true;
  const opt = classifyLongOptionToken(token);
  if (!opt) return false;
  return (
    opt.globalKind !== undefined || appFields.has(cliFieldOption(opt, appFields).name)
  );
}
