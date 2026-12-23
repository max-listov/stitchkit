/**
 * Peer-free PostgreSQL connection configuration helper (`stitchkit/postgres`).
 *
 * `pg`'s `ConnectionParameters` merges parsed `connectionString` query parameters on top of
 * `config`, so any `?options=...` (including an empty `?options=`) in `DATABASE_URL` silently
 * overwrites `config.options` and erases required `-c TimeZone=UTC` / `-c search_path=...` flags.
 *
 * This module surgically removes `options` query parameters from the raw `connectionString`
 * (without rewriting unrelated query segments or credentials), validates raw option fragments
 * against PostgreSQL `pg_split_opts` boundaries, and appends structured `parameters`,
 * `searchPath`, and `timeZone` (defaulting to `'UTC'`) at the end so later startup options win.
 */

// biome-ignore lint/suspicious/noControlCharactersInRegex: explicitly rejects C0/DEL control characters in PostgreSQL connection strings and startup options
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const ALLOWED_PROTOCOLS = new Set(['postgres:', 'postgresql:', 'socket:']);
const EMPTY_HOST_WITH_CREDS = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*@)\//;
const TIME_ZONE_PATTERN = /^[A-Za-z0-9_+-][A-Za-z0-9_./+:,-]{0,127}$/;
const SEARCH_PATH_ITEM_PATTERN =
  /^(?:\$user|"\$user"|[A-Za-z_][A-Za-z0-9_$]{0,62}|"(?:[^"\\\s]|""){1,63}")$/;
const PARAMETER_NAME_PATTERN =
  /^[A-Za-z_][A-Za-z0-9_]{0,62}(?:\.[A-Za-z_][A-Za-z0-9_]{0,62})?$/;
const RESERVED_PARAMETERS = new Set(['timezone', 'search_path']);

/**
 * Minimal PostgreSQL connection configuration accepted and returned by
 * {@link postgresConnectionConfig}, structurally compatible with `pg.PoolConfig`
 * and `PrismaPg` without importing `pg`.
 */
export interface PostgresConnectionConfig {
  /** PostgreSQL connection URL (with any `?options=` stripped) or raw Unix socket path. */
  connectionString: string;
  /** Merged PostgreSQL startup `options` string (`-c key=value ...`), omitted when empty. */
  options?: string | undefined;
}

/**
 * Structured session parameters appended after any URL or config `options` by
 * {@link postgresConnectionConfig}.
 */
export interface PostgresConnectionOptions {
  /**
   * Session `TimeZone` enforced via `-c TimeZone=<value>`. Defaults to `'UTC'`.
   * Pass `null` to omit setting `TimeZone`.
   */
  timeZone?: string | null | undefined;
  /**
   * Session `search_path` enforced via `-c search_path=<schemas>`, as a comma-separated
   * string or an array of schema identifiers (including `$user` or double-quoted names).
   */
  searchPath?: string | readonly string[] | undefined;
  /**
   * Additional PostgreSQL session parameters appended as `-c <name>=<value>` before
   * `searchPath` and `timeZone`. `timezone` and `search_path` (case-insensitive) are
   * rejected here so callers use the dedicated fields.
   */
  parameters?: Readonly<Record<string, string>> | undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function parseAndStripConnectionString(raw: unknown): {
  readonly connectionString: string;
  readonly urlOptions: readonly string[];
} {
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw !== raw.trim() ||
    CONTROL_CHAR_PATTERN.test(raw)
  ) {
    throw new TypeError(
      'postgresConnectionConfig received an invalid PostgreSQL connectionString',
    );
  }
  if (raw.startsWith('/')) {
    return { connectionString: raw, urlOptions: [] };
  }

  const candidateUrl = EMPTY_HOST_WITH_CREDS.test(raw)
    ? raw.replace(EMPTY_HOST_WITH_CREDS, '$1___stitchkit_empty_host___/')
    : raw;
  let parsed: URL;
  try {
    parsed = new URL(candidateUrl);
  } catch {
    throw new TypeError(
      'postgresConnectionConfig received an invalid PostgreSQL connectionString',
    );
  }
  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    throw new TypeError(
      'postgresConnectionConfig connectionString must use postgres://, postgresql://, or socket:',
    );
  }
  if (parsed.protocol === 'socket:') {
    if (parsed.pathname.length === 0) {
      throw new TypeError(
        'postgresConnectionConfig socket: connectionString must include a socket path',
      );
    }
  } else if (!raw.slice(parsed.protocol.length).startsWith('//')) {
    throw new TypeError(
      'postgresConnectionConfig connectionString must use an authority-form postgres:// or postgresql:// URL',
    );
  }

  const hashIndex = raw.indexOf('#');
  const withoutHash = hashIndex === -1 ? raw : raw.slice(0, hashIndex);
  const hashPart = hashIndex === -1 ? '' : raw.slice(hashIndex);
  const queryIndex = withoutHash.indexOf('?');
  if (queryIndex === -1) {
    return { connectionString: raw, urlOptions: [] };
  }

  const beforeQuery = withoutHash.slice(0, queryIndex);
  const rawQuery = withoutHash.slice(queryIndex + 1);
  const segments = rawQuery.split('&');
  const keptSegments: string[] = [];
  const urlOptions: string[] = [];
  let strippedAny = false;

  for (const segment of segments) {
    // Prefix `&` so WHATWG URLSearchParams does not strip a literal leading `?` in
    // segments such as `??options=...` or `&?options=...` (pg-connection-string keeps `?options`).
    const params = new URLSearchParams(`&${segment}`);
    if (params.has('options')) {
      strippedAny = true;
      for (const value of params.getAll('options')) {
        urlOptions.push(value);
      }
    } else {
      keptSegments.push(segment);
    }
  }

  if (!strippedAny) {
    return { connectionString: raw, urlOptions: [] };
  }
  const remaining = keptSegments.filter((segment) => segment.length > 0);
  const connectionString =
    remaining.length > 0
      ? `${beforeQuery}?${remaining.join('&')}${hashPart}`
      : `${beforeQuery}${hashPart}`;
  return { connectionString, urlOptions };
}

function normalizeRawOptionFragment(raw: string, source: string): string | undefined {
  if (CONTROL_CHAR_PATTERN.test(raw)) {
    throw new TypeError(
      `postgresConnectionConfig ${source} must not contain control characters`,
    );
  }
  const tokens: string[] = [];
  let current = '';
  let inToken = false;
  let escaping = false;
  let start = -1;
  let end = -1;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === undefined) break;
    if (escaping) {
      current += ch;
      escaping = false;
      end = i + 1;
      continue;
    }
    if (ch === '\\') {
      if (!inToken) {
        inToken = true;
        if (start === -1) start = i;
      }
      escaping = true;
      end = i + 1;
      continue;
    }
    if (ch === ' ') {
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
      continue;
    }
    if (/\s/.test(ch)) {
      throw new TypeError(
        `postgresConnectionConfig ${source} contains unsupported whitespace characters`,
      );
    }
    if (!inToken) {
      inToken = true;
      if (start === -1) start = i;
    }
    current += ch;
    end = i + 1;
  }

  if (escaping) {
    throw new TypeError(
      `postgresConnectionConfig ${source} must not end with an unescaped backslash`,
    );
  }
  if (inToken) {
    tokens.push(current);
  }
  if (tokens.length === 0) return undefined;
  if (tokens.includes('--')) {
    throw new TypeError(
      `postgresConnectionConfig ${source} must not contain a standalone "--" option terminator`,
    );
  }
  if (tokens[tokens.length - 1] === '-c') {
    throw new TypeError(
      `postgresConnectionConfig ${source} must not end with an incomplete "-c" flag`,
    );
  }
  return raw.slice(start, end);
}

function formatTimeZoneFlag(value: unknown): string | undefined {
  if (value === null) return undefined;
  const timeZone = value === undefined ? 'UTC' : value;
  if (
    typeof timeZone !== 'string' ||
    timeZone.includes('..') ||
    !TIME_ZONE_PATTERN.test(timeZone)
  ) {
    throw new TypeError(
      'postgresConnectionConfig options.timeZone must be a valid PostgreSQL time zone name, UTC offset, or null',
    );
  }
  return `-c TimeZone=${timeZone}`;
}

function formatSearchPathFlag(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  let items: string[];
  if (typeof value === 'string') {
    if (CONTROL_CHAR_PATTERN.test(value)) {
      throw new TypeError(
        'postgresConnectionConfig options.searchPath must not contain control characters',
      );
    }
    items = value.split(',').map((part) => part.trim());
  } else if (Array.isArray(value)) {
    if (value.length === 0) {
      throw new TypeError(
        'postgresConnectionConfig options.searchPath must not be empty',
      );
    }
    items = [];
    for (const entry of value) {
      if (
        typeof entry !== 'string' ||
        entry.length === 0 ||
        entry !== entry.trim() ||
        entry.includes(',') ||
        CONTROL_CHAR_PATTERN.test(entry)
      ) {
        throw new TypeError(
          'postgresConnectionConfig options.searchPath entries must be valid trimmed schema names without commas',
        );
      }
      items.push(entry);
    }
  } else {
    throw new TypeError(
      'postgresConnectionConfig options.searchPath must be a string or an array of schema names',
    );
  }

  for (const item of items) {
    if (
      item.length === 0 ||
      CONTROL_CHAR_PATTERN.test(item) ||
      !SEARCH_PATH_ITEM_PATTERN.test(item)
    ) {
      throw new TypeError(
        `postgresConnectionConfig options.searchPath contains an invalid schema identifier: ${item}`,
      );
    }
  }
  return `-c search_path=${items.join(',')}`;
}

function formatParameterFlags(value: unknown): readonly string[] {
  if (value === undefined) return [];
  if (!isPlainObject(value)) {
    throw new TypeError(
      'postgresConnectionConfig options.parameters must be a plain object',
    );
  }
  const seen = new Set<string>();
  const flags: string[] = [];
  for (const [name, paramValue] of Object.entries(value)) {
    if (!PARAMETER_NAME_PATTERN.test(name)) {
      throw new TypeError(
        `postgresConnectionConfig options.parameters contains an invalid parameter name: ${name}`,
      );
    }
    const normalized = name.toLowerCase();
    if (RESERVED_PARAMETERS.has(normalized)) {
      throw new TypeError(
        `postgresConnectionConfig options.parameters forbids "${name}"; use the dedicated timeZone or searchPath option`,
      );
    }
    if (seen.has(normalized)) {
      throw new TypeError(
        `postgresConnectionConfig options.parameters contains duplicate parameter "${name}"`,
      );
    }
    seen.add(normalized);
    if (
      typeof paramValue !== 'string' ||
      paramValue.length === 0 ||
      CONTROL_CHAR_PATTERN.test(paramValue) ||
      /\s/.test(paramValue) ||
      paramValue.includes('\\')
    ) {
      throw new TypeError(
        `postgresConnectionConfig options.parameters.${name} must be a non-empty string without whitespace, backslashes, or control characters`,
      );
    }
    flags.push(`-c ${name}=${paramValue}`);
  }
  return flags;
}

function resolveConnectionConfig(
  rest: Record<string, unknown> | undefined,
  rawConnectionString: unknown,
  rawConfigOptions: unknown,
  options: PostgresConnectionOptions | undefined,
): PostgresConnectionConfig {
  if (options !== undefined && !isPlainObject(options)) {
    throw new TypeError('postgresConnectionConfig options must be a plain object');
  }
  const { connectionString, urlOptions } =
    parseAndStripConnectionString(rawConnectionString);
  const parts: string[] = [];
  for (const fragment of urlOptions) {
    const normalized = normalizeRawOptionFragment(fragment, 'URL options');
    if (normalized !== undefined) parts.push(normalized);
  }
  if (rawConfigOptions !== undefined) {
    if (typeof rawConfigOptions !== 'string') {
      throw new TypeError('postgresConnectionConfig config.options must be a string');
    }
    const normalized = normalizeRawOptionFragment(rawConfigOptions, 'config.options');
    if (normalized !== undefined) parts.push(normalized);
  }
  for (const flag of formatParameterFlags(options?.parameters)) {
    parts.push(flag);
  }
  const searchPathFlag = formatSearchPathFlag(options?.searchPath);
  if (searchPathFlag !== undefined) parts.push(searchPathFlag);
  const timeZoneFlag = formatTimeZoneFlag(options?.timeZone);
  if (timeZoneFlag !== undefined) parts.push(timeZoneFlag);

  const mergedOptions = parts.length > 0 ? parts.join(' ') : undefined;
  return {
    ...rest,
    connectionString,
    ...(mergedOptions !== undefined && { options: mergedOptions }),
  };
}

/**
 * Build a `pg.PoolConfig` / `PrismaPg` connection object that preserves user `?options=` from
 * `connectionString`, strips `options` from the URL so `pg` cannot overwrite `config.options`,
 * and appends structured session parameters (`parameters`, `searchPath`, and `timeZone`,
 * defaulting to `'UTC'`) at the end.
 */
export function postgresConnectionConfig(
  connectionString: string,
  options?: PostgresConnectionOptions,
): PostgresConnectionConfig;
export function postgresConnectionConfig<T extends PostgresConnectionConfig>(
  config: T,
  options?: PostgresConnectionOptions,
): Omit<T, 'connectionString' | 'options'> & PostgresConnectionConfig;
export function postgresConnectionConfig(
  input: string | PostgresConnectionConfig,
  options?: PostgresConnectionOptions,
): PostgresConnectionConfig {
  if (typeof input === 'string') {
    return resolveConnectionConfig(undefined, input, undefined, options);
  }
  if (!isPlainObject(input)) {
    throw new TypeError(
      'postgresConnectionConfig expects a connection string or a plain config object',
    );
  }
  const { connectionString: rawUrl, options: rawConfigOptions, ...rest } = input;
  return resolveConnectionConfig(rest, rawUrl, rawConfigOptions, options);
}
