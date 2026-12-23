import { hasRawAuthorityAtSign, sanitizeHttpUrl } from '../../internal/http-url';
import { ConnectionUrlError } from './errors';

/**
 * The SSRF fence for a connection. A connection URL is application
 * configuration, so it is validated once at definition; every outbound request
 * then has to name a host the connection already declared.
 */

/** Parse and require an `http(s)` URL without embedded credentials or raw authority `@`. */
export function assertConnectionUrl(
  rawUrl: string,
  connectionName: string,
  baseUrl?: string | URL,
): URL {
  let url: URL;
  try {
    url = baseUrl === undefined ? new URL(rawUrl) : new URL(rawUrl, baseUrl);
  } catch {
    // Do not attach the caught TypeError as cause — Node's URL TypeError retains `input` verbatim.
    throw new ConnectionUrlError(
      `Connection "${connectionName}" has an unparseable URL`,
      '[invalid-url]',
    );
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ConnectionUrlError(
      `Connection "${connectionName}" must use http(s), got "${url.protocol}"`,
      sanitizeHttpUrl(url),
    );
  }
  if (
    url.username !== '' ||
    url.password !== '' ||
    hasRawAuthorityAtSign(rawUrl, baseUrl)
  ) {
    throw new ConnectionUrlError(
      `Connection "${connectionName}" URL must not contain embedded credentials`,
      sanitizeHttpUrl(url),
    );
  }
  return url;
}

/**
 * The allowed-host set: the connection URL's own host, plus any explicitly
 * declared extras. A request to a host outside this set never reaches `fetch`.
 */
export function connectionAllowedHosts(
  connectionUrl: URL,
  extra?: readonly string[],
): Set<string> {
  const hosts = new Set<string>([connectionUrl.host.toLowerCase()]);
  for (const host of extra ?? []) hosts.add(host.toLowerCase());
  return hosts;
}

/** Refuse a request whose host is neither the connection host nor an allowed extra. */
export function assertAllowedHost(
  url: URL,
  allowedHosts: ReadonlySet<string>,
  connectionName: string,
): void {
  if (!allowedHosts.has(url.host.toLowerCase())) {
    throw new ConnectionUrlError(
      `Connection "${connectionName}" refused request to host "${url.host}": not the connection host or an allowed host`,
      sanitizeHttpUrl(url),
    );
  }
}
