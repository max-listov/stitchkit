import { apiPublicUrl, apiUrl } from '@app/config/addresses';
import { env } from '@/env';

/** Where the web role reaches the API role: every proxied request and server render. */
export function internalApiUrl(): string {
  return apiUrl(env);
}

/**
 * Where the browser reaches the API role itself, when it is not this origin.
 *
 * The realtime socket always asks, because a WebSocket upgrade cannot be
 * forwarded by the web role. HTTP asks only in the variant `cross-origin.ts`
 * describes. A deployment behind one routing layer names no such address.
 */
export function publicApiUrl(): string | undefined {
  return apiPublicUrl(env);
}
