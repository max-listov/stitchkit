/** The whole body of a response made here. A `Response` shows its body as a stream only. */
const wholeBodies = new WeakMap<Response, string>();

/**
 * The body of a response of {@link jsonResponse}, for a server that would otherwise send a short answer in
 * pieces. `undefined` for any other response and for one that somebody has read.
 */
export function wholeBodyOf(response: Response): string | undefined {
  return response.bodyUsed ? undefined : wholeBodies.get(response);
}

/**
 * Portable JSON response builder.
 *
 * `Response.json()` is absent in `whatwg-fetch` (used by React Native), so
 * every framework JSON response goes through this helper instead. Preserves
 * `JSON.stringify` failure semantics (BigInt, circular structures, `undefined`)
 * and does not overwrite a caller-supplied `content-type` header.
 */
export function jsonResponse(body: unknown, init?: ResponseInit): Response {
  const json = JSON.stringify(body);
  if (json === undefined) {
    throw new TypeError('Value is not JSON serializable');
  }
  const headers =
    init?.headers !== undefined
      ? new Response(null, { headers: init.headers }).headers
      : new Headers();
  if (!headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }
  const response = new Response(json, { ...init, headers });
  wholeBodies.set(response, json);
  return response;
}
