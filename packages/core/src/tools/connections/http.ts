import { HTTP_REDIRECT_STATUSES, sanitizeHttpUrl } from '../../internal/http-url';
import { ConnectionUrlError } from './errors';
import { assertAllowedHost, assertConnectionUrl } from './ssrf';

function isRedirectResponse(response: Response): boolean {
  if (response.type === 'opaqueredirect') return true;
  if (HTTP_REDIRECT_STATUSES.has(response.status)) return true;
  return (
    response.status >= 300 &&
    response.status < 400 &&
    response.status !== 304 &&
    response.headers.has('location')
  );
}

/** Redirects require a new host-owned connection declaration. */
export async function fetchConnection(
  target: URL | string,
  init: RequestInit,
  allowedHosts: ReadonlySet<string>,
  connectionName: string,
): Promise<Response> {
  const url = assertConnectionUrl(target.toString(), connectionName);
  assertAllowedHost(url, allowedHosts, connectionName);
  const response = await fetch(url, { ...init, redirect: 'manual' });
  if (isRedirectResponse(response)) {
    await response.body?.cancel().catch(() => undefined);
    throw new ConnectionUrlError(
      `Connection "${connectionName}" refused a redirect`,
      sanitizeHttpUrl(url),
    );
  }
  return response;
}
