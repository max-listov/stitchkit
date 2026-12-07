/**
 * Public declaration-clean entrypoint module for {@link createSafeFetch}.
 *
 * Keeps the exported surface (`stitchkit/server` and `stitchkit/node`) completely
 * free of `@types/node` (`node:http`, `Buffer`) and internal transport seams.
 */
import type { SafeFetchLookup } from './safe-fetch-policy';
import { createSafeFetchWithTransport } from './secure-fetch';

/** SSRF-safe, DNS-pinned fetch function assignable to `ClientFetch`. */
export type SafeFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

/** Configuration for {@link createSafeFetch}; every option is eagerly validated at construction. */
export interface SafeFetchOptions {
  /** Deadline in ms for final response headers across DNS, connects and redirects. Default `15_000`. */
  timeoutMs?: number;
  /** Deadline in ms for consuming the response body after headers arrive. Default `120_000`. */
  bodyTimeoutMs?: number;
  /** Abort when neither headers nor body chunks arrive for this many ms. Unset: no idle cap. */
  idleTimeoutMs?: number;
  /** Maximum redirect hops to follow (`0` refuses redirects). Default `5`. */
  maxRedirects?: number;
  /** Maximum decoded response body bytes (streaming limit). Default `16 * 1024 * 1024` (16 MiB). */
  maxResponseBytes?: number;
  /** Require `https:` on the initial URL and every redirect hop. Default `false`. */
  requireHttps?: boolean;
  /**
   * Allow private/loopback/internal hosts: `false` (default, public only), `true` (trusted
   * network), or a list of exact `host` / `host:port` entries (monotonic: a redirect through
   * an unlisted public host cannot pivot back into the allowlist).
   */
  allowPrivateHosts?: boolean | readonly string[];
  /** Transparently decompress `gzip`/`x-gzip`/`deflate`/`br` under `maxResponseBytes`. Default `true`. */
  decompress?: boolean;
  /** Custom DNS lookup returning IP literals for a hostname; all returned IPs are still validated. */
  lookup?: SafeFetchLookup;
}

/**
 * Create an SSRF-guarded, DNS-pinned outbound `fetch` function with per-hop redirect
 * re-validation, TLS SNI preservation, streaming decompression, and hard byte/time bounds.
 */
export function createSafeFetch(options: SafeFetchOptions = {}): SafeFetch {
  return createSafeFetchWithTransport(options);
}
