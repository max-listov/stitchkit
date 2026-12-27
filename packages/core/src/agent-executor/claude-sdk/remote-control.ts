import { z } from 'zod';
import { nonEmptyString } from '../session-primitives';
import type { ClaudeSdkRun } from './driver';

/**
 * Options passed when enabling Remote Control on a live Claude SDK session.
 * Forwarded only on explicit host calls to {@link ClaudeSdkSession.enableRemoteControl}.
 */
export interface ClaudeSdkRemoteControlOptions {
  /** Session display name shown in remote Claude clients. */
  readonly name?: string | undefined;
  /** Previous bridge session ID (`cse_*`) to reattach after sleep or restart. */
  readonly reattachSessionId?: string | undefined;
  /** Whether Claude Code should keep the remote session alive when the local process exits. */
  readonly keepSessionOnExit?: boolean | undefined;
  /** Initial git branch label reported to the remote bridge. */
  readonly startBranch?: string | undefined;
  /** Whether the session title was generated automatically rather than provided by the user. */
  readonly titleGenerated?: boolean | undefined;
}

/** Internal SDK argument shape accepted by `Query.enableRemoteControl(enabled, name?, options?)`. */
interface RawRemoteControlOptions {
  readonly reattachSessionId?: string;
  readonly keepSessionOnExit?: boolean;
  readonly startBranch?: string;
  readonly titleGenerated?: boolean;
}

/**
 * Result returned directly to the caller of {@link ClaudeSdkSession.enableRemoteControl}.
 *
 * Treat `sessionUrl`, `connectUrl`, and `environmentId` as live session access credentials:
 * keep them strictly in the caller's hands and never write them to logs, runtime events,
 * or error messages.
 */
export type ClaudeSdkRemoteControlResult =
  | {
      readonly enabled: true;
      readonly bridgeSessionId?: string | undefined;
      readonly sessionUrl?: string | undefined;
      readonly connectUrl?: string | undefined;
      readonly environmentId?: string | undefined;
      readonly bridgeEpoch?: number | undefined;
      readonly keepsSessionOnExit?: boolean | undefined;
    }
  | {
      readonly enabled: false;
    };

/**
 * Typed error raised when {@link ClaudeSdkSession.enableRemoteControl} is called on an
 * installed `@anthropic-ai/claude-agent-sdk` query that does not expose `enableRemoteControl()`.
 */
export class ClaudeSdkRemoteControlUnsupportedError extends Error {
  readonly code = 'CLAUDE_SDK_REMOTE_CONTROL_UNSUPPORTED' as const;

  constructor(
    message = 'The configured Claude SDK query does not support enableRemoteControl()',
  ) {
    super(message);
    this.name = 'ClaudeSdkRemoteControlUnsupportedError';
  }
}

const InitRemoteControlSchema = z.looseObject({
  remote_control_available: z.boolean().optional(),
});

const optNonEmpty = z.string().optional().transform(nonEmptyString);

const RemoteControlEnableResponseSchema = z.looseObject({
  bridge_session_id: optNonEmpty,
  session_url: optNonEmpty,
  connect_url: optNonEmpty,
  environment_id: optNonEmpty,
  bridge_epoch: z.int().nonnegative().optional(),
  keeps_session_on_exit: z.boolean().optional(),
});

/** Extract `remote_control_available` from a Claude SDK `initializationResult()` payload. */
export function extractRemoteControlAvailable(initResult: unknown): boolean | undefined {
  const parsed = InitRemoteControlSchema.safeParse(initResult);
  return parsed.success ? parsed.data.remote_control_available : undefined;
}

function assertOptionalNonEmptyString(
  field: string,
  value: string | undefined,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(
      `Claude SDK enableRemoteControl ${field} must be a non-empty string`,
    );
  }
  return value;
}

function assertOptionalBoolean(
  field: string,
  value: boolean | undefined,
): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') {
    throw new TypeError(`Claude SDK enableRemoteControl ${field} must be a boolean`);
  }
  return value;
}

function hasAnyOption(options: ClaudeSdkRemoteControlOptions | undefined): boolean {
  if (options === undefined) return false;
  return (
    options.name !== undefined ||
    options.reattachSessionId !== undefined ||
    options.keepSessionOnExit !== undefined ||
    options.startBranch !== undefined ||
    options.titleGenerated !== undefined
  );
}

/**
 * Invoke the internal `Query.enableRemoteControl` control RPC with runtime feature detection
 * and strict validation. Never embeds raw response fields or access URLs in error messages.
 */
export async function invokeClaudeSdkRemoteControl(
  query: ClaudeSdkRun,
  enabled: boolean,
  options?: ClaudeSdkRemoteControlOptions,
): Promise<ClaudeSdkRemoteControlResult> {
  if (typeof enabled !== 'boolean') {
    throw new TypeError('Claude SDK enableRemoteControl requires a boolean enabled flag');
  }
  if (!enabled && hasAnyOption(options)) {
    throw new TypeError(
      'Claude SDK enableRemoteControl(false) does not accept enable options',
    );
  }

  const name = enabled ? assertOptionalNonEmptyString('name', options?.name) : undefined;
  const reattachSessionId = enabled
    ? assertOptionalNonEmptyString('reattachSessionId', options?.reattachSessionId)
    : undefined;
  const keepSessionOnExit = enabled
    ? assertOptionalBoolean('keepSessionOnExit', options?.keepSessionOnExit)
    : undefined;
  const startBranch = enabled
    ? assertOptionalNonEmptyString('startBranch', options?.startBranch)
    : undefined;
  const titleGenerated = enabled
    ? assertOptionalBoolean('titleGenerated', options?.titleGenerated)
    : undefined;

  const fn = query.enableRemoteControl;
  if (typeof fn !== 'function') {
    throw new ClaudeSdkRemoteControlUnsupportedError();
  }

  if (!enabled) {
    await fn.call(query, false);
    return { enabled: false };
  }

  const rawOptions: RawRemoteControlOptions = {
    ...(reattachSessionId !== undefined && { reattachSessionId }),
    ...(keepSessionOnExit !== undefined && { keepSessionOnExit }),
    ...(startBranch !== undefined && { startBranch }),
    ...(titleGenerated !== undefined && { titleGenerated }),
  };
  const hasRawOptions = Object.keys(rawOptions).length > 0;
  const rawResponse = hasRawOptions
    ? await fn.call(query, true, name, rawOptions)
    : name !== undefined
      ? await fn.call(query, true, name)
      : await fn.call(query, true);

  // Never include rawResponse in errors so session_url / connect_url / environment_id cannot leak.
  const parsed = RemoteControlEnableResponseSchema.safeParse(rawResponse);
  if (!parsed.success) {
    throw new Error('Claude SDK enableRemoteControl(true) returned an invalid response');
  }
  const data = parsed.data;
  return {
    enabled: true,
    ...(data.bridge_session_id !== undefined && {
      bridgeSessionId: data.bridge_session_id,
    }),
    ...(data.session_url !== undefined && { sessionUrl: data.session_url }),
    ...(data.connect_url !== undefined && { connectUrl: data.connect_url }),
    ...(data.environment_id !== undefined && { environmentId: data.environment_id }),
    ...(data.bridge_epoch !== undefined && { bridgeEpoch: data.bridge_epoch }),
    ...(data.keeps_session_on_exit !== undefined && {
      keepsSessionOnExit: data.keeps_session_on_exit,
    }),
  };
}
