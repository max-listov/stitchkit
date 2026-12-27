/** One bounded document of a release over HTTPS, and the refusal of a release. */
import { z } from 'zod';
import { messageOf } from '../internal/error-message';
import type { SafeFetch } from '../internal/safe-fetch';
import { readCapped } from '../internal/secure-fetch';
import { oneLine } from './reason';
import type { ProductRefusalCode } from './result';

export const MAX_RELEASE_TEXT_BYTES = 1024 * 1024;

/** A release that will not be installed, with the code a plan refuses it under. */
export class ProductReleaseError extends Error {
  /** What the server answered, when it answered and refused. */
  readonly status: number | undefined;

  constructor(
    readonly code: Extract<
      ProductRefusalCode,
      | 'release-unavailable'
      | 'release-unverified'
      | 'release-invalid'
      | 'unsupported-machine'
    >,
    message: string,
    options?: ErrorOptions & { status?: number },
  ) {
    super(oneLine(message), options);
    this.status = options?.status;
    this.name = 'ProductReleaseError';
  }
}

/** Download one bounded document over HTTPS. GitHub's API answers 403 to a request without a user agent. */
export async function download(
  fetch: SafeFetch,
  url: string,
  signal: AbortSignal,
): Promise<Uint8Array> {
  let response: Response;
  let body: Uint8Array | null;
  try {
    response = await fetch(url, { signal, headers: { 'user-agent': 'stitchkit' } });
    body = response.ok ? await readCapped(response, MAX_RELEASE_TEXT_BYTES) : null;
    if (!response.ok) await response.body?.cancel().catch(() => undefined);
  } catch (error) {
    signal.throwIfAborted();
    throw new ProductReleaseError('release-unavailable', `${url}: ${messageOf(error)}`, {
      cause: error,
    });
  }
  if (!response.ok)
    throw new ProductReleaseError(
      'release-unavailable',
      `${url} answered ${response.status}`,
      { status: response.status },
    );
  if (body === null)
    throw new ProductReleaseError(
      'release-invalid',
      `${url} is larger than ${MAX_RELEASE_TEXT_BYTES} bytes`,
    );
  return body;
}

/** An answer of GitHub's API, down to the fields that `schema` names. */
export function jsonAnswer<T>(schema: z.ZodType<T>) {
  return z
    .instanceof(Uint8Array)
    .transform((bytes, ctx): unknown => {
      try {
        return JSON.parse(new TextDecoder().decode(bytes));
      } catch {
        ctx.addIssue({ code: 'custom', message: 'not JSON' });
        return z.NEVER;
      }
    })
    .pipe(schema);
}
