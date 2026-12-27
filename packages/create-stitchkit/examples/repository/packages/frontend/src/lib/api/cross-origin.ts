/**
 * THE VARIANT: a browser that must reach the API role at a different origin.
 *
 * The default in this example is same-origin (`lib/api/client.ts`): the browser
 * calls `/api/…` and the web role forwards. Only the realtime socket dials
 * `API_PUBLIC_URL`, because a WebSocket upgrade does not survive a proxying
 * route handler. This variant sends HTTP there too, for separate hostnames with
 * nothing in front of them.
 *
 * Switching HTTP to this variant is one line in `queries.ts`:
 *
 * ```ts
 * // before
 * import { repositoryApi } from './client'
 * fetcher: () => repositoryApi.read()
 * // after
 * import { repositoryApiCrossOrigin } from './cross-origin'
 * fetcher: () => repositoryApiCrossOrigin().read()
 * ```
 *
 * What that costs, in order:
 *
 * 1. **The address is a property of the place**, so it can never be compiled
 *    in. The server reads it per request and hands it to the browser
 *    (`providers/index.tsx` → `providers/client-providers.tsx`).
 * 2. **Nothing can be built at import time.** The client has to be constructed
 *    on FIRST USE — hence the parentheses, which the default path does not pay.
 * 3. **Order matters.** Anything reading the origin must render inside
 *    `<Providers>`; outside it, the value is not there yet.
 * 4. **The API role needs `WEB_PUBLIC_URL`**: it admits the pages of that
 *    address, for HTTP and for the realtime handshake alike.
 *
 * None of that is wrong — it is the correct shape for the case. It is simply
 * not the case most projects have, which is why it is not the body of the
 * example.
 */
import { createRepositoryApi } from './client';

let apiPublicUrl: string | undefined;

/** Supplied by the server, once, above every consumer. */
export function setApiPublicUrl(supplied: string | undefined): void {
  apiPublicUrl = supplied;
}

/**
 * Where the realtime socket connects, or `undefined` when this deployment serves
 * both roles on one origin: the socket then uses the page's own, where a routing
 * layer forwards `/socket.io`.
 */
export function optionalApiPublicUrl(): string | undefined {
  return apiPublicUrl;
}

let crossOriginApi: ReturnType<typeof createRepositoryApi> | undefined;

/** Built on FIRST USE: the address arrives at runtime, not at import. */
export function repositoryApiCrossOrigin(): ReturnType<typeof createRepositoryApi> {
  if (!apiPublicUrl) {
    throw new Error(
      'The public address of the API role has not been provided. Set API_PUBLIC_URL and render this inside <Providers>, which supplies it from the server.',
    );
  }
  crossOriginApi ??= createRepositoryApi(apiPublicUrl);
  return crossOriginApi;
}
