import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { AgentMessagePart } from '../../agent-parts/parts';
import { claudeUserContent } from '../claude/protocol';
import { type DriverImageOptions, inlineParts } from '../image-input';
import type { SessionLiveness } from '../session-primitives';
import type { RunningQueryHandle, SdkTurnSlot } from './query-loop';

/** Maximum concurrent unsettled mid-turn steers tracked on one active Claude turn (I10). */
const MAX_PENDING_STEERS_PER_TURN = 64;

/**
 * Scheduling priority for {@link ClaudeSdkSession.steerTurn}:
 * - `'next'` (default): soft mid-turn folding — lets in-flight tools finish and folds the user
 *   message alongside the next tool result without aborting the turn; if the model is already
 *   streaming its final answer, runs immediately as a continuation within the same turn stream.
 * - `'now'`: preemptive redirect — aborts in-flight streaming or tool execution and immediately
 *   runs the steered message within the same turn stream.
 */
export const ClaudeSdkSteerPrioritySchema = z.enum(['next', 'now']);

/** Priority controlling how Claude Code injects a mid-turn steer message. */
export type ClaudeSdkSteerPriority = z.infer<typeof ClaudeSdkSteerPrioritySchema>;

/** Input to {@link ClaudeSdkSession.steerTurn}. */
export interface ClaudeSdkSteerTurnInput {
  /** Non-empty ordered text and image parts delivered into the active turn (images via `resolveFile`). */
  readonly input: readonly AgentMessagePart[];
  /**
   * Optional UUID stamped onto `SDKUserMessage.uuid` for transcript reconciliation through
   * `findTranscriptInput`. Must be a valid UUID when provided; a fresh UUID is generated when
   * omitted and returned on {@link ClaudeSdkSteerTurnResult.clientId}.
   */
  readonly clientId?: string | undefined;
  /**
   * Optional guard naming the turn that must still be active when steering is sent.
   * Rejects with `TypeError` when a different turn is currently running.
   */
  readonly expectedTurnId?: string | undefined;
  /**
   * How Claude Code schedules the steered message relative to the running turn.
   * Defaults to `'next'` (soft mid-turn folding without aborting active tools).
   */
  readonly priority?: ClaudeSdkSteerPriority | undefined;
}

/** Result returned by {@link ClaudeSdkSession.steerTurn} once the message is queued onto the open stream. */
export interface ClaudeSdkSteerTurnResult {
  /** Identifier of the active turn that accepted the steered input. */
  readonly turnId: string;
  /** UUID stamped onto the outgoing `SDKUserMessage.uuid` (caller-supplied or generated). */
  readonly clientId: string;
}

/** Canonical UUID template type required by the Claude Agent SDK `SDKUserMessage.uuid` field. */
export type ClaudeSdkUuid = `${string}-${string}-${string}-${string}-${string}`;

/** The SDK keys a user message by a UUID; a client id of another form is refused, not coerced. */
export function isClaudeSdkUuid(value: string): value is ClaudeSdkUuid {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

function validateSteerArguments(steerInput: ClaudeSdkSteerTurnInput): {
  readonly clientId: ClaudeSdkUuid | undefined;
  readonly expectedTurnId: string | undefined;
  readonly priority: ClaudeSdkSteerPriority;
} {
  if (!Array.isArray(steerInput.input) || steerInput.input.length === 0) {
    throw new TypeError('Claude SDK steerTurn requires at least one input part');
  }
  let clientId: ClaudeSdkUuid | undefined;
  if (steerInput.clientId !== undefined) {
    if (
      typeof steerInput.clientId !== 'string' ||
      !isClaudeSdkUuid(steerInput.clientId)
    ) {
      throw new TypeError('The Agent SDK driver needs a UUID client id');
    }
    clientId = steerInput.clientId;
  }
  let expectedTurnId: string | undefined;
  if (steerInput.expectedTurnId !== undefined) {
    if (
      typeof steerInput.expectedTurnId !== 'string' ||
      steerInput.expectedTurnId.trim().length === 0
    ) {
      throw new TypeError(
        'Claude SDK steerTurn requires a non-empty expectedTurnId when provided',
      );
    }
    expectedTurnId = steerInput.expectedTurnId;
  }
  let priority: ClaudeSdkSteerPriority = 'next';
  if (steerInput.priority !== undefined) {
    const parsed = ClaudeSdkSteerPrioritySchema.safeParse(steerInput.priority);
    if (!parsed.success) {
      throw new TypeError(
        `Claude SDK steerTurn priority must be "next" or "now", received ${JSON.stringify(steerInput.priority)}`,
      );
    }
    priority = parsed.data;
  }
  return { clientId, expectedTurnId, priority };
}

function assertSteerableTurn(
  turn: SdkTurnSlot | undefined,
  active: RunningQueryHandle | undefined,
  expectedTurnId: string | undefined,
  clientId: ClaudeSdkUuid | undefined,
): { readonly turn: SdkTurnSlot; readonly active: RunningQueryHandle } {
  if (turn === undefined || turn.settled || active === undefined) {
    throw new Error('Cannot steer turn: no Claude turn is currently running');
  }
  if (turn.state.interruptRequested) {
    throw new Error('Cannot steer turn: the active Claude turn was interrupted');
  }
  if (expectedTurnId !== undefined && expectedTurnId !== turn.state.turnId) {
    throw new TypeError(
      `Expected active Claude turn ${expectedTurnId}, but current turn is ${turn.state.turnId}`,
    );
  }
  if (turn.state.pendingSteers.size >= MAX_PENDING_STEERS_PER_TURN) {
    throw new RangeError(
      `Claude SDK steerTurn cannot queue more than ${MAX_PENDING_STEERS_PER_TURN} pending steers on one turn`,
    );
  }
  if (
    clientId !== undefined &&
    (clientId === turn.state.initialClientId || turn.state.pendingSteers.has(clientId))
  ) {
    throw new TypeError(
      `Claude SDK steerTurn clientId ${clientId} is already active on this turn`,
    );
  }
  return { turn, active };
}

/** Build the `steerTurn` dispatcher for one open Claude SDK session. */
export function createSdkSteerTurn(input: {
  readonly imageOptions: DriverImageOptions;
  readonly sessionId: string;
  readonly signal: AbortSignal;
  readonly liveness: SessionLiveness;
  readonly getTurn: () => SdkTurnSlot | undefined;
  readonly getRunning: () => RunningQueryHandle | undefined;
}): (steerInput: ClaudeSdkSteerTurnInput) => Promise<ClaudeSdkSteerTurnResult> {
  return async (steerInput) => {
    input.liveness.ensureAlive();
    const {
      clientId: explicitClientId,
      expectedTurnId,
      priority,
    } = validateSteerArguments(steerInput);
    const { turn, active } = assertSteerableTurn(
      input.getTurn(),
      input.getRunning(),
      expectedTurnId,
      explicitClientId,
    );
    const parts = await inlineParts(steerInput.input, {
      ...input.imageOptions,
      driverLabel: 'The Agent SDK driver',
      signal: input.signal,
    });
    input.liveness.ensureAlive();
    const currentTurn = input.getTurn();
    if (currentTurn !== turn || currentTurn.settled) {
      throw new Error(
        'Cannot steer turn: the active Claude turn ended before steering was sent',
      );
    }
    if (currentTurn.state.interruptRequested) {
      throw new Error('Cannot steer turn: the active Claude turn was interrupted');
    }
    if (input.getRunning() !== active) {
      throw new Error(
        'Cannot steer turn: the Claude SDK query ended before steering was sent',
      );
    }
    const clientId = explicitClientId ?? randomUUID();
    if (turn.state.pendingSteers.size >= MAX_PENDING_STEERS_PER_TURN) {
      throw new RangeError(
        `Claude SDK steerTurn cannot queue more than ${MAX_PENDING_STEERS_PER_TURN} pending steers on one turn`,
      );
    }
    if (
      clientId === turn.state.initialClientId ||
      turn.state.pendingSteers.has(clientId)
    ) {
      throw new TypeError(
        `Claude SDK steerTurn clientId ${clientId} is already active on this turn`,
      );
    }
    turn.state.pendingSteers.add(clientId);
    try {
      active.send({
        type: 'user',
        message: { role: 'user', content: claudeUserContent(parts) },
        parent_tool_use_id: null,
        uuid: clientId,
        session_id: input.sessionId,
        priority,
      });
    } catch (error) {
      turn.state.pendingSteers.delete(clientId);
      throw error;
    }
    return { turnId: turn.state.turnId, clientId };
  };
}
