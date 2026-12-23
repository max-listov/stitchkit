/**
 * Self-reported client attribution headers for local control sockets.
 *
 * Because `Bun.serve({ unix })` does not expose OS-verified peer credentials
 * (`SO_PEERCRED` / `LOCAL_PEERCRED`, → ADR 0347, 0376), every header-derived identity
 * is explicitly tagged `verified: false` so UIs and call journals never confuse
 * a self-reported label with kernel-authenticated process identity.
 */
import { assertPositiveSafeInteger } from '../internal/positive-integer';

const DEFAULT_HEADER_PREFIX = 'x-client-';
const DEFAULT_MAX_FIELD_LENGTH = 128;

/** Attribution fields extracted from local-control request headers. */
export type ReportedClientField = 'client' | 'harness' | 'model' | 'session' | 'machine';

const REPORTED_CLIENT_FIELDS: readonly ReportedClientField[] = [
  'client',
  'harness',
  'model',
  'session',
  'machine',
];

/**
 * Self-reported client metadata extracted from request headers.
 * Always carries `verified: false` — headers are caller-supplied and spoofable
 * by any process running as the same OS user.
 */
export interface ReportedClient {
  readonly verified: false;
  readonly client?: string;
  readonly harness?: string;
  readonly model?: string;
  readonly session?: string;
  readonly machine?: string;
}

/** Header-naming and sanitization options for {@link extractReportedClient}. */
export interface ReportedClientOptions {
  /** Header prefix for `<prefix><field>` lookup (case-insensitive). Default `'x-client-'`. */
  readonly headerPrefix?: string;
  /** Explicit per-field header names overriding `headerPrefix`. */
  readonly headers?: Partial<Record<ReportedClientField, string>>;
  /** Maximum Unicode code points kept per field after stripping control chars. Default `128`. */
  readonly maxFieldLength?: number;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional stripping of C0/DEL control bytes
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]+/g;

function sanitizeHeaderValue(raw: string | null, maxLength: number): string | undefined {
  if (raw === null) return undefined;
  const cleaned = raw.replace(CONTROL_CHARS_RE, '').trim();
  if (cleaned.length === 0) return undefined;
  const chars = [...cleaned];
  return chars.length > maxLength ? chars.slice(0, maxLength).join('') : cleaned;
}

/**
 * Extract sanitized self-reported client attribution from `request` headers.
 * Strips all C0/DEL control characters (`\r`, `\n`, `\t`, NUL, etc.), trims
 * whitespace, truncates each field to `maxFieldLength`, and always marks
 * `verified: false`.
 */
export function extractReportedClient(
  request: Request,
  options: ReportedClientOptions = {},
): ReportedClient {
  assertPositiveSafeInteger(
    'extractReportedClient maxFieldLength',
    options.maxFieldLength,
  );
  const maxLength = options.maxFieldLength ?? DEFAULT_MAX_FIELD_LENGTH;
  const prefix = (options.headerPrefix ?? DEFAULT_HEADER_PREFIX).toLowerCase();

  let client: string | undefined;
  let harness: string | undefined;
  let model: string | undefined;
  let session: string | undefined;
  let machine: string | undefined;

  for (const field of REPORTED_CLIENT_FIELDS) {
    const headerName = options.headers?.[field] ?? `${prefix}${field}`;
    const value = sanitizeHeaderValue(request.headers.get(headerName), maxLength);
    if (value === undefined) continue;
    if (field === 'client') client = value;
    else if (field === 'harness') harness = value;
    else if (field === 'model') model = value;
    else if (field === 'session') session = value;
    else machine = value;
  }

  return {
    verified: false,
    ...(client !== undefined && { client }),
    ...(harness !== undefined && { harness }),
    ...(model !== undefined && { model }),
    ...(session !== undefined && { session }),
    ...(machine !== undefined && { machine }),
  };
}
