import type { AgentMessagePart } from './schemas';

interface CallState {
  toolName: string;
  /**
   * Left open across a later user message. It still accepts its own answer and
   * result, but no longer owes one to the rounds that came after it.
   */
  detached?: true;
  phase:
    | 'called'
    | 'requested'
    | 'approved'
    | 'denied'
    | 'input-requested'
    | 'input-responded'
    | 'input-cancelled'
    | 'result';
}

/** Ephemeral call/approval/input validation state, never execution authority. */
export interface ToolChronology {
  calls: ReadonlyMap<string, CallState>;
  approvals: ReadonlyMap<string, string>;
  inputs: ReadonlyMap<string, string>;
  pending: number;
  resultsStarted: boolean;
}

export function createToolChronology(): ToolChronology {
  return {
    calls: new Map(),
    approvals: new Map(),
    inputs: new Map(),
    pending: 0,
    resultsStarted: false,
  };
}

/** Return a new state only if every part is valid; an omitted record changes nothing. */
export function advanceToolChronology(
  previous: ToolChronology,
  parts: readonly AgentMessagePart[],
): ToolChronology | undefined {
  const calls = new Map(previous.calls);
  const approvals = new Map(previous.approvals);
  const inputs = new Map(previous.inputs);
  let { pending, resultsStarted } = previous;
  for (const part of parts) {
    if (part.type === 'tool-call') {
      // Parallel calls may precede their approval/input requests. A dependent round
      // cannot begin while a returning round still owes any result.
      if (calls.has(part.callId) || (resultsStarted && pending > 0)) return undefined;
      if (pending === 0) resultsStarted = false;
      calls.set(part.callId, { toolName: part.toolName, phase: 'called' });
      pending += 1;
    } else if (part.type === 'tool-approval-request') {
      const call = calls.get(part.callId);
      if (call?.phase !== 'called' || approvals.has(part.approvalId)) return undefined;
      approvals.set(part.approvalId, part.callId);
      calls.set(part.callId, { ...call, phase: 'requested' });
    } else if (part.type === 'tool-approval-response') {
      const callId = approvals.get(part.approvalId);
      const call = callId === undefined ? undefined : calls.get(callId);
      if (callId === undefined || !call || call.phase !== 'requested') return undefined;
      calls.set(callId, { ...call, phase: part.approved ? 'approved' : 'denied' });
    } else if (part.type === 'tool-input-request') {
      const call = calls.get(part.callId);
      if (
        !call ||
        (call.phase !== 'called' && call.phase !== 'approved') ||
        inputs.has(part.inputId)
      ) {
        return undefined;
      }
      inputs.set(part.inputId, part.callId);
      calls.set(part.callId, { ...call, phase: 'input-requested' });
    } else if (part.type === 'tool-input-response') {
      const callId = inputs.get(part.inputId);
      const call = callId === undefined ? undefined : calls.get(callId);
      if (callId === undefined || !call || call.phase !== 'input-requested')
        return undefined;
      calls.set(callId, {
        ...call,
        phase: part.answer.cancelled === true ? 'input-cancelled' : 'input-responded',
      });
    } else if (part.type === 'tool-result') {
      const call = calls.get(part.callId);
      if (
        !call ||
        call.toolName !== part.toolName ||
        call.phase === 'result' ||
        call.phase === 'requested' ||
        call.phase === 'input-requested' ||
        ((call.phase === 'denied' || call.phase === 'input-cancelled') &&
          part.outcome === 'success')
      )
        return undefined;
      calls.set(part.callId, { ...call, phase: 'result' });
      if (!call.detached) {
        pending -= 1;
        resultsStarted = true;
      }
    }
  }
  return { calls, approvals, inputs, pending, resultsStarted };
}

/**
 * A user message starts a new round. A call still open then — a question or an
 * approval the person did not answer — stays answerable, but stops gating the
 * calls of later rounds. Settled calls release their identities.
 */
export function detachUnsettledToolCalls(previous: ToolChronology): ToolChronology {
  const calls = new Map<string, CallState>();
  for (const [callId, call] of previous.calls) {
    if (call.phase !== 'result') calls.set(callId, { ...call, detached: true });
  }
  const keep = (entries: ReadonlyMap<string, string>) =>
    new Map([...entries].filter(([, callId]) => calls.has(callId)));
  return {
    calls,
    approvals: keep(previous.approvals),
    inputs: keep(previous.inputs),
    pending: 0,
    resultsStarted: false,
  };
}

/** Only approvals and input requests may suspend a projected record with a result still outstanding. */
export function canProjectToolChronology(state: ToolChronology): boolean {
  return [...state.calls.values()].every(({ phase }) => phase !== 'called');
}
