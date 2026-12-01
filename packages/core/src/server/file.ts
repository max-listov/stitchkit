/**
 * Range-capable file serving — RFC 7233 (`206` / `416` / `Content-Range`) plus
 * the conditional-request handling that Range correctness depends on (`ETag` /
 * `Last-Modified` / `If-Range` / `If-None-Match` / `If-Modified-Since` → `304`).
 *
 * `parseByteRange` and the validator helpers are pure. `serveFile` is the one
 * responder built on top, and `staticRoute` answers through it. Both run on Bun
 * and Node: the metadata comes from `node:fs`, and the body streams the
 * requested bytes without reading the whole file into memory. → ADR 0023, ADR 0281.
 */
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { isWithinDir, realPathWithinDir } from '../internal/within-dir';
import { mimeForPath } from './mime';
import type { RawRoute } from './types';

/** What a `staticRoute` adds to every file it serves, and which hidden names it serves. */
export interface StaticRouteOptions {
  /** Value for the `Cache-Control` header, verbatim. */
  cacheControl?: string;
  /**
   * Path segments starting with a dot that may be served, by exact name —
   * `['.well-known']`. Every other dot segment (`.env`, `.git`, `.npmrc`) answers
   * `404`, wherever it sits in the path. Default: none.
   */
  allowedDotNames?: readonly string[];
}

function assertDotNames(names: readonly string[]): ReadonlySet<string> {
  for (const name of names) {
    if (!/^\.[^/\\]+$/.test(name) || name === '..') {
      throw new Error(
        `staticRoute: allowedDotNames entry ${JSON.stringify(name)} is not one dot-segment name (like ".well-known")`,
      );
    }
  }
  return new Set(names);
}

/**
 * Build a static-file route. URL-derived paths pass both lexical and realpath
 * containment checks, so an in-root symlink cannot escape `dir`; a path with a
 * dot segment (`/.env`, `/.git/config`) answers `404` unless the name is in
 * `allowedDotNames`; the file itself is answered by `serveFile` (Range,
 * validators, `304`, streaming).
 */
export function staticRoute(
  prefix: string,
  dir: string,
  options: StaticRouteOptions = {},
): RawRoute {
  const cleanPrefix = prefix.replace(/\/+$/, '');
  const root = resolve(dir.replace(/\/+$/, ''));
  const allowedDotNames = assertDotNames(options.allowedDotNames ?? []);
  return {
    method: 'GET',
    path: `${cleanPrefix}/*filePath`,
    handler: async (req: Request): Promise<Response> => {
      const pathname = new URL(req.url).pathname;
      let rel: string;
      try {
        rel = decodeURIComponent(pathname.slice(cleanPrefix.length)).replace(/^\/+/, '');
      } catch {
        return new Response('Bad request', { status: 400 });
      }
      const target = resolve(root, rel);
      if (!isWithinDir(root, target)) return new Response('Forbidden', { status: 403 });
      // Hidden files are refused by name before the filesystem is asked, so a
      // `.env` or `.git` that happens to sit in the served directory never
      // leaves it. `404`, as for a file that is not there.
      const hidden = rel
        .split('/')
        .some((segment) => segment.startsWith('.') && !allowedDotNames.has(segment));
      if (hidden) return new Response('Not found', { status: 404 });
      const realTarget = await realPathWithinDir(root, target);
      if (realTarget === null) return new Response('Not found', { status: 404 });
      return serveFile(req, { path: realTarget, cacheControl: options.cacheControl });
    },
  };
}

/** An inclusive byte range `[start, end]`. */
export interface ByteRange {
  start: number;
  end: number;
}

/**
 * Parse a single-range `Range` header against a known `size`.
 *
 * - `null` — no header, malformed, or multiple ranges (caller serves the full
 *   `200` body; ignoring an unparseable Range is RFC-compliant).
 * - `'unsatisfiable'` — a well-formed range that lies outside the file (the
 *   caller answers `416` with `Content-Range: bytes * /size`).
 * - `{ start, end }` — an inclusive, clamped range to serve as `206`.
 *
 * Multiple ranges (`bytes=0-9,20-29`) are intentionally unsupported and return
 * `null` (no `multipart/byteranges`). → ADR 0023.
 */
export function parseByteRange(
  header: string | null,
  size: number,
): ByteRange | 'unsatisfiable' | null {
  if (!header) return null;
  const match = /^bytes=(.+)$/.exec(header.trim());
  const rawSpec = match?.[1];
  if (rawSpec === undefined) return null;
  const spec = rawSpec.trim();
  // Multiple ranges — not supported; ignore Range and serve the full body.
  if (spec.includes(',')) return null;

  const dash = spec.indexOf('-');
  if (dash === -1) return null;
  const startStr = spec.slice(0, dash).trim();
  const endStr = spec.slice(dash + 1).trim();

  // Suffix range: `bytes=-N` → the last N bytes.
  if (startStr === '') {
    if (!/^\d+$/.test(endStr)) return null;
    const suffix = Number(endStr);
    // `bytes=-0` (last zero bytes) and any suffix on an empty file: nothing to send.
    if (suffix === 0 || size === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }

  if (!/^\d+$/.test(startStr)) return null;
  const start = Number(startStr);
  if (size === 0 || start >= size) return 'unsatisfiable';

  // Open-ended: `bytes=N-` → N to the last byte.
  if (endStr === '') return { start, end: size - 1 };
  if (!/^\d+$/.test(endStr)) return null;

  const end = Number(endStr);
  if (end < start) return null; // malformed, e.g. `bytes=5-3`
  return { start, end: end >= size ? size - 1 : end };
}

/**
 * A weak entity tag derived from size + mtime — cheap (no content hashing) and
 * stable across requests. Weak because two files with the same size and mtime
 * are treated as equivalent, which is the right trade for static media.
 */
export function weakETag(size: number, mtimeMs: number): string {
  return `W/"${size.toString(16)}-${Math.floor(mtimeMs).toString(16)}"`;
}

// Only the validators that are actually emitted participate — a disabled `etag`
// or `lastModified` is `undefined` and never matched (a client cannot revalidate
// against a validator the response does not advertise).
interface Validators {
  etag?: string;
  lastModifiedMs?: number;
}

/** HTTP dates have one-second resolution — compare on whole seconds. */
function leSeconds(aMs: number, bMs: number): boolean {
  return Math.floor(aMs / 1000) <= Math.floor(bMs / 1000);
}

/**
 * `304 Not Modified` decision. `If-None-Match` wins over `If-Modified-Since`
 * (RFC 9110 §13.1.3); a bare `*` matches any existing representation (so it holds
 * even with no validator emitted — the resource exists). A specific tag / date is
 * matched only against an enabled validator.
 */
function isNotModified(req: Request, v: Validators): boolean {
  const inm = req.headers.get('if-none-match');
  if (inm !== null) {
    const value = inm.trim();
    if (value === '*') return true;
    if (v.etag === undefined) return false;
    return value
      .split(',')
      .map((t) => t.trim())
      .includes(v.etag);
  }
  const ims = req.headers.get('if-modified-since');
  if (ims !== null) {
    if (v.lastModifiedMs === undefined) return false;
    const since = Date.parse(ims);
    if (Number.isNaN(since)) return false;
    return leSeconds(v.lastModifiedMs, since);
  }
  return false;
}

/**
 * `If-Range` gate: honour the `Range` only when the client's validator still
 * matches the current file, otherwise serve the full `200` (so a changed file is
 * never stitched together from stale and fresh bytes). No `If-Range` → honour.
 * Compared only against enabled validators.
 */
function ifRangeMatches(req: Request, v: Validators): boolean {
  const ir = req.headers.get('if-range');
  if (ir === null) return true;
  const value = ir.trim();
  if (v.etag !== undefined && value === v.etag) return true;
  if (v.lastModifiedMs !== undefined) {
    const asDate = Date.parse(value);
    if (!Number.isNaN(asDate)) return leSeconds(v.lastModifiedMs, asDate);
  }
  return false;
}

/** ASCII fallback for a `Content-Disposition` filename — no regex, no raw bytes. */
function asciiFilename(filename: string): string {
  let out = '';
  for (let i = 0; i < filename.length; i++) {
    const code = filename.charCodeAt(i);
    // Printable ASCII, minus the quote and backslash that break the quoted form.
    out +=
      code >= 0x20 && code < 0x7f && code !== 0x22 && code !== 0x5c ? filename.charAt(i) : '_';
  }
  return out;
}

function contentDisposition(disposition: 'inline' | 'attachment', filename: string): string {
  // ASCII `filename=` for old clients + RFC 5987 `filename*=` for the real name.
  return `${disposition}; filename="${asciiFilename(filename)}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

export interface ServeFileOptions {
  /** Absolute (or cwd-relative) path to the file. The caller owns containment. */
  path: string;
  /** MIME type. Auto-detected from the path extension when omitted. */
  contentType?: string;
  /** Sets `Content-Disposition` with this filename. */
  filename?: string;
  /** `Content-Disposition` type. Defaults to `inline` (set with `filename`). */
  disposition?: 'inline' | 'attachment';
  /** Value for the `Cache-Control` header, verbatim. */
  cacheControl?: string;
  /** Emit a weak `ETag` (default `true`). */
  etag?: boolean;
  /** Emit `Last-Modified` (default `true`). */
  lastModified?: boolean;
}

/**
 * Serve a file with full Range + conditional-request support. Returns:
 * `405` (non GET/HEAD), `404` (missing), `304` (fresh per `If-None-Match` /
 * `If-Modified-Since`), `200` (full — no/ignored Range), `206` (range), or `416`
 * (unsatisfiable range). Always sets `Accept-Ranges: bytes` and `nosniff`; a
 * `HEAD` returns every header with an empty body. A directory is `404`.
 *
 * Runs on Bun and Node. The caller is responsible for path containment — for
 * URL-derived paths use `staticRoute` or `isWithinDir`. → ADR 0023, ADR 0281.
 */
export async function serveFile(req: Request, opts: ServeFileOptions): Promise<Response> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return new Response('Method not allowed', {
      status: 405,
      headers: { Allow: 'GET, HEAD' },
    });
  }

  const info = await stat(opts.path).catch(() => null);
  if (!info?.isFile()) {
    return new Response('Not found', { status: 404 });
  }

  const size = info.size;
  const mtimeMs = info.mtimeMs;
  const contentType = opts.contentType ?? mimeForPath(opts.path);
  const useEtag = opts.etag !== false;
  const useLastModified = opts.lastModified !== false;
  // Build only the validators we advertise — a disabled one stays `undefined` so
  // conditional checks never match against a validator the response omits.
  const etag = useEtag ? weakETag(size, mtimeMs) : undefined;
  const validators: Validators = {
    etag,
    lastModifiedMs: useLastModified ? mtimeMs : undefined,
  };
  const isHead = req.method === 'HEAD';

  const base = new Headers();
  base.set('Accept-Ranges', 'bytes');
  base.set('X-Content-Type-Options', 'nosniff');
  if (etag) base.set('ETag', etag);
  if (useLastModified) base.set('Last-Modified', new Date(mtimeMs).toUTCString());
  if (opts.cacheControl) base.set('Cache-Control', opts.cacheControl);
  if (opts.filename) {
    base.set(
      'Content-Disposition',
      contentDisposition(opts.disposition ?? 'inline', opts.filename),
    );
  } else if (opts.disposition) {
    base.set('Content-Disposition', opts.disposition);
  }

  // 304 — only when we actually expose a validator to compare against.
  if ((useEtag || useLastModified) && isNotModified(req, validators)) {
    return new Response(null, { status: 304, headers: base });
  }

  const rangeHeader = req.headers.get('range');
  const range =
    rangeHeader !== null && ifRangeMatches(req, validators)
      ? parseByteRange(rangeHeader, size)
      : null;

  if (range === 'unsatisfiable') {
    base.set('Content-Range', `bytes */${size}`);
    base.set('Content-Type', contentType);
    return new Response(null, { status: 416, headers: base });
  }

  if (range) {
    const length = range.end - range.start + 1;
    base.set('Content-Type', contentType);
    base.set('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
    base.set('Content-Length', String(length));
    const body = isHead ? null : fileBody(opts.path, range.start, range.end);
    return new Response(body, { status: 206, headers: base });
  }

  base.set('Content-Type', contentType);
  base.set('Content-Length', String(size));
  return new Response(isHead || size === 0 ? null : fileBody(opts.path, 0, size - 1), {
    status: 200,
    headers: base,
  });
}

/**
 * The inclusive byte span `[start, end]` as a streamed body. Bun gets its lazy
 * file slice, which the server sends without copying through JavaScript; Node
 * gets a read stream of the same span.
 */
function fileBody(path: string, start: number, end: number): Blob | ReadableStream {
  if ('Bun' in globalThis) return Bun.file(path).slice(start, end + 1);
  const source = createReadStream(path, { start, end });
  const chunks = source[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await chunks.next();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    cancel() {
      source.destroy();
    },
  });
}
