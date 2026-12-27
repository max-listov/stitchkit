import type { AgentRuntimeResult } from '../runtime-result';

/**
 * Process-local admission for one conversation key.
 *
 * Live submissions are the one executing (`head`) and one successor per conversation
 * (`pending`): conversations may share a key, and a run answers only its own. A further
 * submission of a conversation coalesces onto its successor instead of queueing, so it
 * cannot accumulate work faster than the key retires it. Per-key acceptance barriers
 * serialise the durable write → publish → coordinator handoff chain regardless of
 * `coalescePending`, so the coordinator always receives runs in the exact order
 * `orderRuns` / `reduceAcquire` expects.
 */
export interface RuntimeAdmission {
  runId: string;
  completion: {
    promise: Promise<AgentRuntimeResult>;
    resolve(value: AgentRuntimeResult | PromiseLike<AgentRuntimeResult>): void;
    reject(reason?: unknown): void;
  };
}

export interface RuntimeAcceptanceBarrier {
  readonly previous: Promise<void>;
  release(): void;
}

export interface RuntimeAdmissionLane {
  head?: RuntimeAdmission;
  /** By conversation, in the order they run. */
  readonly pending: Map<string, RuntimeAdmission>;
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
  enqueueAcceptance(key: string): RuntimeAcceptanceBarrier;
  waitForAcceptances(key: string): Promise<void>;
}

export function createRuntimeAdmissionLanes(): RuntimeAdmissionLanes {
  const lanes = new Map<string, RuntimeAdmissionLane>();
  const acceptanceTails = new Map<string, Promise<void>>();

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

    enqueueAcceptance(key) {
      const previous = acceptanceTails.get(key) ?? Promise.resolve();
      const done = Promise.withResolvers<void>();
      const next = previous.catch(() => undefined).then(() => done.promise);
      acceptanceTails.set(key, next);
      let released = false;
      return {
        previous,
        release() {
          if (released) return;
          released = true;
          done.resolve();
          if (acceptanceTails.get(key) === next) {
            acceptanceTails.delete(key);
          }
        },
      };
    },

    async waitForAcceptances(key) {
      // The tail is replaced by each acceptance, so settling on a stale tail
      // would return before a submission accepted in the meantime.
      while (true) {
        const tail = acceptanceTails.get(key);
        if (!tail) return;
        await tail.catch(() => undefined);
        if (acceptanceTails.get(key) === tail) return;
      }
    },
  };
}
