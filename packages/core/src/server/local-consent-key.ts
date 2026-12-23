/**
 * Host-side primitive for issuing a scoped local program key over a Unix
 * control socket strictly after explicit human approval in a native dialog
 * outside the web page. → ADR 0346.
 *
 * Security invariants:
 * - Fail-closed session & role checks before touching `consent`:
 *   `callerCanManageKeys === true` (else `403 KEYS_MANAGE_REQUIRED`),
 *   `allowsKeyManagement === false` (else `403 ROLE_NOT_ALLOWED`).
 * - Single-pending-prompt lock acquired synchronously after validation and
 *   authorization so malformed requests cannot DoS the lock while concurrent
 *   valid requests (and other guarded control routes) receive `409 CONSENT_PENDING`.
 * - Bounded by `withSignalDeadline(consentTimeoutMs, request.signal)` +
 *   `raceAbort` so a slow or non-cooperative consent implementation cannot hang
 *   or issue an orphaned key after timeout (`408 INIT_TIMEOUT`, `retryable: false`)
 *   or client disconnect (`499 REQUEST_ABORTED`).
 * - Successful responses set `Cache-Control: no-store` and return the issued
 *   key once.
 */
import { z } from 'zod';
import { AppError } from '../contract/errors';
import { raceAbort } from '../internal/abort-race';
import { assertTimerMs, withSignalDeadline } from '../internal/deadline';
import { jsonResponse } from '../internal/json-response';
import { assertPositiveSafeInteger } from '../internal/positive-integer';
import { isRecord } from '../internal/typed';
import {
  extractReportedClient,
  type ReportedClient,
  type ReportedClientOptions,
} from './local-control-reporter';
import { errorResponse, parseBody } from './raw';
import type { RawRoute } from './types';

const DEFAULT_INIT_KEY_PATH = '/v1/init-key';
const DEFAULT_MAX_BODY_BYTES = 16 * 1024;
const DEFAULT_CONSENT_TIMEOUT_MS = 60_000;

/** Default request body schema for {@link createLocalConsentKeyIssuance}. */
export const LocalConsentKeyRequestSchema = z.strictObject({
  role: z.string().min(1).max(128),
  scope: z.string().min(1).max(256).optional(),
  name: z.string().min(1).max(128).optional(),
});

/** Default parsed request type for {@link createLocalConsentKeyIssuance}. */
export type LocalConsentKeyRequest = z.infer<typeof LocalConsentKeyRequestSchema>;

/** Human decision returned by the native consent prompt port. */
export type LocalConsentDecision = 'approve' | 'deny' | 'timeout';

/** Fail-closed authorization verdict supplied by the host application. */
export interface LocalConsentAuthorization<TAuth = unknown> {
  /** Must be strictly `true` — otherwise refused with `403 KEYS_MANAGE_REQUIRED`. */
  readonly callerCanManageKeys: boolean;
  /** Must be strictly `false` — roles able to manage keys are always refused (`403 ROLE_NOT_ALLOWED`). */
  readonly allowsKeyManagement: boolean;
  /** Human-readable summary presented in the native consent prompt. */
  readonly summary: string;
  /** Optional application-owned authorization details forwarded to `issueKey`. */
  readonly authorized?: TAuth;
}

/** Prompt payload handed to the host's native consent port. */
export interface LocalConsentQuestion<TRequest> {
  readonly request: TRequest;
  readonly client: ReportedClient;
  readonly summary: string;
}

/** Configuration for {@link createLocalConsentKeyIssuance}. */
export interface LocalConsentKeyConfig<
  TRequest = LocalConsentKeyRequest,
  TAuth = unknown,
  TIssued = unknown,
> {
  /** Raw route path mounted on the Unix listener. Default `'/v1/init-key'`. */
  readonly path?: string;
  /** Optional custom Zod schema overriding {@link LocalConsentKeyRequestSchema}. */
  readonly requestSchema?: z.ZodType<TRequest>;
  /** Maximum JSON request body size in bytes. Default `16384` (16 KiB). */
  readonly maxBodyBytes?: number;
  /** Maximum milliseconds to wait for human consent before `408 INIT_TIMEOUT`. Default `60000`. */
  readonly consentTimeoutMs?: number;
  /** Self-reported client attribution header options. */
  readonly reporter?: ReportedClientOptions;
  /**
   * Verify the current desktop session can manage keys and that the requested
   * role cannot escalate to key management. Runs before `consent`.
   */
  readonly authorizeRequest: (input: {
    readonly request: TRequest;
    readonly client: ReportedClient;
    readonly rawRequest: Request;
  }) => LocalConsentAuthorization<TAuth> | Promise<LocalConsentAuthorization<TAuth>>;
  /** Show the native out-of-page consent prompt and return the human decision. */
  readonly consent: (
    question: LocalConsentQuestion<TRequest>,
    options: { readonly signal: AbortSignal },
  ) => LocalConsentDecision | Promise<LocalConsentDecision>;
  /** Issue the scoped credential once after explicit approval. */
  readonly issueKey: (input: {
    readonly request: TRequest;
    readonly authorization: LocalConsentAuthorization<TAuth>;
    readonly client: ReportedClient;
  }) => TIssued | Promise<TIssued>;
}

/** Local consent-gated key issuance route and shared pending-prompt guard. */
export interface LocalConsentKeyIssuance {
  /** `POST` raw route to mount on `createServer({ unix, rawRoutes: [issuance.route, ...] })`. */
  readonly route: RawRoute;
  /** Whether a native consent prompt is currently awaiting human response. */
  isConsentPending(): boolean;
  /**
   * Wrap another fetch handler so other local control routes fail closed with
   * `409 CONSENT_PENDING` while a native consent prompt is open.
   */
  guardWhileConsentPending<TServer = unknown>(
    next: (request: Request, server: TServer) => Response | Promise<Response>,
  ): (request: Request, server: TServer) => Promise<Response>;
}

class ConsentTimeoutError extends Error {
  constructor() {
    super('Consent prompt timed out');
    this.name = 'ConsentTimeoutError';
  }
}

function consentPendingResponse(): Response {
  return errorResponse(
    new AppError('CONSENT_PENDING', {
      status: 409,
      message: 'Another key-issuance consent prompt is currently open',
      retryable: false,
    }),
  );
}

async function awaitBoundedConsent<TRequest>(
  consent: LocalConsentKeyConfig<TRequest, unknown, unknown>['consent'],
  question: LocalConsentQuestion<TRequest>,
  consentTimeoutMs: number,
  requestSignal: AbortSignal,
): Promise<
  | { readonly ok: true; readonly decision: LocalConsentDecision }
  | { readonly ok: false; readonly response: Response }
> {
  try {
    const decision = await withSignalDeadline(
      consentTimeoutMs,
      requestSignal,
      () => new ConsentTimeoutError(),
      (signal) => raceAbort(Promise.resolve(consent(question, { signal })), signal),
    );
    return { ok: true, decision };
  } catch (error) {
    if (error instanceof ConsentTimeoutError) {
      return {
        ok: false,
        response: errorResponse(
          new AppError('INIT_TIMEOUT', {
            status: 408,
            message: 'Key-issuance consent prompt timed out',
            retryable: false,
          }),
        ),
      };
    }
    if (requestSignal.aborted) {
      return {
        ok: false,
        response: errorResponse(
          new AppError('REQUEST_ABORTED', {
            status: 499,
            message: 'Client disconnected while awaiting consent',
            retryable: false,
          }),
        ),
      };
    }
    return { ok: false, response: errorResponse(error) };
  }
}

/**
 * Create the local Unix-socket raw route and pending-consent guard for issuing
 * a scoped program key strictly after native human approval.
 */
export function createLocalConsentKeyIssuance<TAuth = unknown, TIssued = unknown>(
  config: Omit<
    LocalConsentKeyConfig<LocalConsentKeyRequest, TAuth, TIssued>,
    'requestSchema'
  > & {
    readonly requestSchema?: undefined;
  },
): LocalConsentKeyIssuance;
export function createLocalConsentKeyIssuance<
  TRequest,
  TAuth = unknown,
  TIssued = unknown,
>(
  config: LocalConsentKeyConfig<TRequest, TAuth, TIssued> & {
    readonly requestSchema: z.ZodType<TRequest>;
  },
): LocalConsentKeyIssuance;
export function createLocalConsentKeyIssuance<
  TRequest = LocalConsentKeyRequest,
  TAuth = unknown,
  TIssued = unknown,
>(
  config:
    | (Omit<
        LocalConsentKeyConfig<LocalConsentKeyRequest, TAuth, TIssued>,
        'requestSchema'
      > & {
        readonly requestSchema?: undefined;
      })
    | (LocalConsentKeyConfig<TRequest, TAuth, TIssued> & {
        readonly requestSchema: z.ZodType<TRequest>;
      }),
): LocalConsentKeyIssuance {
  if (config.requestSchema !== undefined) {
    return buildLocalConsentKeyIssuance(config, config.requestSchema);
  }
  return buildLocalConsentKeyIssuance(config, LocalConsentKeyRequestSchema);
}

function buildLocalConsentKeyIssuance<TRequest, TAuth, TIssued>(
  config: Omit<LocalConsentKeyConfig<TRequest, TAuth, TIssued>, 'requestSchema'>,
  schema: z.ZodType<TRequest>,
): LocalConsentKeyIssuance {
  const path = config.path ?? DEFAULT_INIT_KEY_PATH;
  if (typeof path !== 'string' || !path.startsWith('/')) {
    throw new TypeError(
      '[stitchkit] createLocalConsentKeyIssuance: path must start with "/"',
    );
  }
  assertPositiveSafeInteger(
    'createLocalConsentKeyIssuance maxBodyBytes',
    config.maxBodyBytes,
  );
  assertTimerMs(
    'createLocalConsentKeyIssuance consentTimeoutMs',
    config.consentTimeoutMs,
  );

  const maxBodyBytes = config.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const consentTimeoutMs = config.consentTimeoutMs ?? DEFAULT_CONSENT_TIMEOUT_MS;

  let pending = false;

  const route: RawRoute = {
    method: 'POST',
    path,
    handler: async (request) => {
      if (pending) return consentPendingResponse();

      const parsed = await parseBody(request, schema, { maxBytes: maxBodyBytes });
      if (parsed === null) {
        if (request.signal.aborted) {
          return errorResponse(
            new AppError('REQUEST_ABORTED', {
              status: 499,
              message: 'Client disconnected while sending key-issuance request',
              retryable: false,
            }),
          );
        }
        return errorResponse(
          new AppError('BAD_REQUEST', {
            status: 400,
            message: 'Invalid key-issuance request body',
            retryable: false,
          }),
        );
      }

      const client = extractReportedClient(request, config.reporter);
      let authorization: LocalConsentAuthorization<TAuth>;
      try {
        authorization = await config.authorizeRequest({
          request: parsed,
          client,
          rawRequest: request,
        });
      } catch (error) {
        return errorResponse(error);
      }

      if (!isRecord(authorization) || authorization.callerCanManageKeys !== true) {
        return errorResponse(
          new AppError('KEYS_MANAGE_REQUIRED', {
            status: 403,
            message: 'Current desktop session does not have permission to manage keys',
            retryable: false,
          }),
        );
      }
      if (authorization.allowsKeyManagement !== false) {
        return errorResponse(
          new AppError('ROLE_NOT_ALLOWED', {
            status: 403,
            message:
              'Roles with key-management privileges cannot be issued via local consent',
            retryable: false,
          }),
        );
      }

      // Synchronous check-and-acquire with zero awaits between them.
      if (pending) return consentPendingResponse();
      pending = true;
      try {
        if (request.signal.aborted) {
          return errorResponse(
            new AppError('REQUEST_ABORTED', {
              status: 499,
              message: 'Client disconnected before consent prompt completed',
              retryable: false,
            }),
          );
        }

        const waited = await awaitBoundedConsent(
          config.consent,
          { request: parsed, client, summary: authorization.summary },
          consentTimeoutMs,
          request.signal,
        );
        if (!waited.ok) return waited.response;

        if (request.signal.aborted) {
          return errorResponse(
            new AppError('REQUEST_ABORTED', {
              status: 499,
              message: 'Client disconnected before key was issued',
              retryable: false,
            }),
          );
        }
        if (waited.decision === 'timeout') {
          return errorResponse(
            new AppError('INIT_TIMEOUT', {
              status: 408,
              message: 'Key-issuance consent prompt timed out',
              retryable: false,
            }),
          );
        }
        if (waited.decision !== 'approve') {
          return errorResponse(
            new AppError('INIT_DENIED', {
              status: 403,
              message: 'Key-issuance request was denied',
              retryable: false,
            }),
          );
        }

        const issued = await config.issueKey({
          request: parsed,
          authorization,
          client,
        });
        return jsonResponse(issued, {
          status: 200,
          headers: { 'cache-control': 'no-store' },
        });
      } catch (error) {
        return errorResponse(error);
      } finally {
        pending = false;
      }
    },
  };

  return {
    route,
    isConsentPending: () => pending,
    guardWhileConsentPending<TServer = unknown>(
      next: (request: Request, server: TServer) => Response | Promise<Response>,
    ) {
      return async (request: Request, server: TServer): Promise<Response> => {
        if (pending) return consentPendingResponse();
        return next(request, server);
      };
    },
  };
}
