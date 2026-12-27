import { z } from 'zod';
import { assertTimerMs } from '../internal/deadline';
import type { SpendReconciler } from './reconcile';
import type { SpendRecord } from './schemas';

const NonNegativeFinite = z.number().nonnegative();

const DeepgramProjectsSchema = z.object({
  projects: z.array(z.object({ project_id: z.string().min(1) })).max(100),
});

const DeepgramRequestRecordSchema = z.object({
  request_id: z.string().min(1),
  response: z
    .object({
      details: z
        .object({
          usd: NonNegativeFinite.nullish(),
          total_audio: NonNegativeFinite.nullish(),
        })
        .nullish(),
    })
    .nullish(),
});

/**
 * Deepgram's live `GET /v1/projects/{id}/requests/{requestId}` returns fields at
 * the top level while its OpenAPI reference wraps them under `request`.
 */
const DeepgramRequestResponseSchema = z.union([
  z.object({ request: DeepgramRequestRecordSchema }).transform(({ request }) => request),
  DeepgramRequestRecordSchema,
]);

/** Configuration for {@link createDeepgramSpendReconciler}. */
export interface DeepgramSpendReconcilerOptions {
  /** Deepgram Management API key (read per lookup when given as a function). */
  readonly apiKey: string | ((record: SpendRecord) => string | Promise<string>);
  /** Optional Deepgram API root (default `'https://api.deepgram.com'`). */
  readonly baseUrl?: string;
  /** Optional known Deepgram project ID; when set, skips `GET /v1/projects`. */
  readonly projectId?: string;
  /** Optional custom `fetch` transport (defaults to global `fetch`). */
  readonly fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  /** Request timeout in milliseconds. Default `15_000`. */
  readonly timeoutMs?: number;
}

function normalizedDeepgramV1Root(baseUrl: string | undefined): URL {
  const raw = (baseUrl ?? 'https://api.deepgram.com').replace(/\/+$/u, '');
  const parsed = new URL(raw);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new TypeError(`Deepgram baseUrl must use http(s), received ${parsed.protocol}`);
  }
  const path = parsed.pathname.replace(/\/+$/u, '');
  const withV1 = path.endsWith('/v1') ? `${path}/` : `${path}/v1/`;
  return new URL(withV1, parsed.origin);
}

async function fetchDeepgramJson(
  transport: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  url: URL,
  apiKey: string,
  timeoutMs: number,
): Promise<{ status: number; body: unknown }> {
  const response = await transport(url, {
    headers: { Authorization: `Token ${apiKey}` },
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'error',
  });
  if (response.status === 404) return { status: 404, body: undefined };
  if (!response.ok) {
    throw new Error(`BILLING_HTTP_${response.status}`);
  }
  return { status: response.status, body: await response.json() };
}

/**
 * Reconcile a pending Deepgram attempt via the Deepgram Management API
 * (`GET /v1/projects` → `GET /v1/projects/{projectId}/requests/{requestId}`).
 *
 * Returns `undefined` when the request is not yet indexed or `usd` is null so
 * `reconcilePendingSpend` retries until `maxPendingAgeMs`, never fabricating a
 * zero cost. An attempt without `providerRequestId` settles immediately as
 * `costStatus: 'unknown'`.
 */
export function createDeepgramSpendReconciler(
  options: DeepgramSpendReconcilerOptions,
): SpendReconciler {
  const timeoutMs = options.timeoutMs ?? 15_000;
  assertTimerMs('timeoutMs', timeoutMs);
  const v1Root = normalizedDeepgramV1Root(options.baseUrl);
  const transport = options.fetch ?? ((input, init) => fetch(input, init));

  return async (record) => {
    const requestId = record.receipt?.facts.providerRequestId;
    if (requestId === undefined) {
      return { costStatus: 'unknown', failureCode: 'no-provider-request-id' };
    }
    const apiKey =
      typeof options.apiKey === 'string' ? options.apiKey : await options.apiKey(record);

    const projectIds = options.projectId
      ? [options.projectId]
      : DeepgramProjectsSchema.parse(
          (
            await fetchDeepgramJson(
              transport,
              new URL('projects', v1Root),
              apiKey,
              timeoutMs,
            )
          ).body,
        ).projects.map((project) => project.project_id);

    for (const projectId of projectIds) {
      const requestUrl = new URL(
        `projects/${encodeURIComponent(projectId)}/requests/${encodeURIComponent(requestId)}`,
        v1Root,
      );
      const { status, body } = await fetchDeepgramJson(
        transport,
        requestUrl,
        apiKey,
        timeoutMs,
      );
      if (status === 404 || body === null) continue;
      const parsed = DeepgramRequestResponseSchema.parse(body);
      if (parsed.request_id !== requestId) {
        throw new Error(
          `Deepgram billing request_id mismatch: expected ${requestId}, received ${parsed.request_id}`,
        );
      }
      const details = parsed.response?.details;
      if (details?.usd == null) return undefined;
      return {
        costStatus: 'reported',
        costUsd: details.usd,
        provider: 'deepgram',
        ...(details.total_audio != null && {
          workUnit: 'seconds',
          workAmount: details.total_audio,
        }),
      };
    }
    return undefined;
  };
}
