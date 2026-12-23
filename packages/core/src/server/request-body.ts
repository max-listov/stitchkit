import { badRequest } from '../contract/errors';
import { abortReason } from '../internal/abort-race';
import { readBoundedText } from '../internal/bounded-body';
import { assertPositiveSafeInteger } from '../internal/positive-integer';

/**
 * The request-body ceiling when nothing configures one: 1 MiB. It bounds a JSON
 * body (`maxJsonBodyBytes` unset on the endpoint and the handler), `parseBody`
 * on a raw route and the audit row's payload read — one number, so an anonymous
 * client cannot make the server buffer a body of any size it chooses.
 */
export const DEFAULT_REQUEST_BODY_BYTES = 1024 * 1024;

/**
 * Read UTF-8 request text, stopping before `maxBytes` is exceeded —
 * {@link DEFAULT_REQUEST_BODY_BYTES} when the endpoint and handler set no
 * `maxJsonBodyBytes`. There is no unbounded read.
 */
export async function readRequestText(
  req: Request,
  maxBytes: number = DEFAULT_REQUEST_BODY_BYTES,
): Promise<string> {
  // A runtime may abort the Fetch Request before a delayed body read starts.
  // `req.text()` is then allowed to remain pending on a transport stream that
  // has already disappeared, so fail from the request's canonical reason first.
  if (req.signal.aborted) throw abortReason(req.signal);
  assertPositiveSafeInteger('maxJsonBodyBytes', maxBytes, Error);

  const result = await readBoundedText(req, { maxBytes, signal: req.signal });
  if (result.kind === 'over-limit')
    badRequest(`JSON body exceeds the ${maxBytes}-byte limit`);
  return result.text;
}
