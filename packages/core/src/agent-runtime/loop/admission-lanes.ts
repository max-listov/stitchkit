import type { AgentRuntimeResult } from '../runtime-result';

/**
 * Process-local admission for one conversation key.
 *
 * Live submissions are the one executing (`head`) and one successor per conversation
 * (`pending`): conversations may share a key, and a run answers only its own. A further
 * submission of a conversation coalesces onto its successor instead of queueing, so it
 * cannot accumulate work faster than the key retires it. `acceptanceTail` serialises acceptance so a caller never observes its
 * ticket before the durable record it refers to exists.
 */
export interface RuntimeAdmission {
  runId: string;
  completion: {
    promise: Promise<AgentRuntimeResult>;
    resolve(value: AgentRuntimeResult | PromiseLike<AgentRuntimeResult>): void;
    reject(reason?: unknown): void;
  };
}

export interface RuntimeAdmissionLane {
  head?: RuntimeAdmission;
  /** By conversation, in the order they run. */
  readonly pending: Map<string, RuntimeAdmission>;
  acceptanceTail: Promise<void>;
}

export interface RuntimeAdmissionReservation {
  lane: RuntimeAdmissionLane;
  admission: RuntimeAdmission;
  shouldSchedule: boolean;
}

export interface RuntimeAdmissionLanes {
  reserve(
    key: string,
    conversationId: string,
    runId: string,
  ): RuntimeAdmissionReservation;
  settle(key: string, admission: RuntimeAdmission): void;
  waitForAcceptances(lane: RuntimeAdmissionLane): Promise<void>;
}

export function createRuntimeAdmissionLanes(): RuntimeAdmissionLanes {
  const lanes = new Map<string, RuntimeAdmissionLane>();

  const admit = (runId: string): RuntimeAdmission => {
    const admission = { runId, completion: Promise.withResolvers<AgentRuntimeResult>() };
    // Observed here so a caller that only awaits `accepted` never turns a
    // rejected completion into an unhandled rejection.
    void admission.completion.promise.catch(() => undefined);
    return admission;
  };

  return {
    reserve(key, conversationId, runId) {
      const existing = lanes.get(key);
      const lane: RuntimeAdmissionLane = existing ?? {
        pending: new Map(),
        acceptanceTail: Promise.resolve(),
      };
      if (!existing) lanes.set(key, lane);
      if (!lane.head) {
        lane.head = admit(runId);
        return { lane, admission: lane.head, shouldSchedule: true };
      }
      const pending = lane.pending.get(conversationId);
      if (pending) return { lane, admission: pending, shouldSchedule: false };
      const admission = admit(runId);
      lane.pending.set(conversationId, admission);
      return { lane, admission, shouldSchedule: true };
    },

    settle(key, admission) {
      const lane = lanes.get(key);
      if (!lane) return;
      if (lane.head?.runId === admission.runId) {
        const next = lane.pending.entries().next().value;
        lane.head = next?.[1];
        if (next) lane.pending.delete(next[0]);
      } else {
        for (const [conversationId, pending] of lane.pending) {
          if (pending.runId === admission.runId) lane.pending.delete(conversationId);
        }
      }
      if (!lane.head) lanes.delete(key);
    },

    async waitForAcceptances(lane) {
      // The tail is replaced by each acceptance, so settling on a stale tail
      // would return before a submission accepted in the meantime.
      while (true) {
        const tail = lane.acceptanceTail;
        await tail.catch(() => undefined);
        if (tail === lane.acceptanceTail) return;
      }
    },
  };
}
