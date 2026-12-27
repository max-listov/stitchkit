/**
 * Where the two roles find each other, and where a browser finds them.
 *
 * Whatever runs the application says it in three variables: `API_URL`,
 * `API_PUBLIC_URL` and `WEB_PUBLIC_URL`. StitchDevKit passes them on a
 * development stand and in a release; any other host can set them the same way.
 * With none of them set the application runs on one machine, and every address
 * follows from `API_PORT` and `WEB_PORT`. So `.env` holds two ports and no
 * address, and there is no second copy to forget.
 *
 * No dependencies: the browser bundle, the roles and the scripts all may read it.
 */
export interface AddressVariables {
  API_PORT?: number | undefined;
  WEB_PORT?: number | undefined;
  API_URL?: string | undefined;
  API_PUBLIC_URL?: string | undefined;
  WEB_PUBLIC_URL?: string | undefined;
  PUBLIC_WEB_HOSTS?: string | undefined;
}

/** The two names a person types for this machine. */
const LOOPBACK = ['127.0.0.1', 'localhost'];

function local(port: number | undefined): string | undefined {
  return port === undefined ? undefined : `http://127.0.0.1:${port}`;
}

/** The same address under the other name of this machine, when it is on this machine. */
function bothNames(address: string): string[] {
  const url = new URL(address);
  if (!LOOPBACK.includes(url.hostname)) return [url.origin];
  return LOOPBACK.map((hostname) => {
    const named = new URL(url);
    named.hostname = hostname;
    return named.origin;
  });
}

/** Nobody named a public address, so the application is for this machine alone. */
function isLocal(env: AddressVariables): boolean {
  return env.WEB_PUBLIC_URL === undefined && env.PUBLIC_WEB_HOSTS === undefined;
}

/** Where the web role reaches the API role. A browser never sees it. */
export function apiUrl(env: AddressVariables): string {
  const address = env.API_URL ?? local(env.API_PORT);
  if (!address) {
    throw new Error('Set API_URL or API_PORT: the web role cannot reach the API role.');
  }
  return address;
}

/**
 * Where a browser reaches the API role itself, which only the realtime socket
 * needs: a route handler cannot proxy a WebSocket upgrade. Nothing means the
 * page's own origin, where a routing layer forwards `/socket.io`.
 */
export function apiPublicUrl(env: AddressVariables): string | undefined {
  return env.API_PUBLIC_URL ?? (isLocal(env) ? local(env.API_PORT) : undefined);
}

/** The browser origins the API role admits, for HTTP and for the socket alike. */
export function webOrigins(env: AddressVariables): string[] {
  const address = env.WEB_PUBLIC_URL ?? (isLocal(env) ? local(env.WEB_PORT) : undefined);
  return address ? bothNames(address) : [];
}

/**
 * The hosts the web role answers for: the ones the deployment lists, or the
 * names of this machine when nobody named a public address.
 */
export function webHosts(env: AddressVariables): string[] {
  if (env.PUBLIC_WEB_HOSTS !== undefined) {
    return env.PUBLIC_WEB_HOSTS.split(',')
      .map((entry) => entry.trim().toLowerCase())
      .filter((entry) => entry.length > 0);
  }
  return webOrigins(env).map((origin) => new URL(origin).host);
}
