import { linkAbortSignals, raceAbort } from '../../internal/abort-race';
import { assertTimerMs, withSignalDeadline } from '../../internal/deadline';
import { assertPositiveSafeInteger } from '../../internal/positive-integer';
import { bindRealtimeServer, type RealtimeServerHandle } from '../../server/realtime';
import {
  type AgentBrowserRequest,
  agentControlRealtimeContract,
} from '../browser/browser-control-contract';
import type {
  AgentControlDelivery,
  AgentControlErrorCode,
  AgentControlResponse,
} from '../browser/control-schema';
import type { HeadlessAgentHarness } from '../harness/harness-contract';
import {
  type AgentHarnessControlServerConfig,
  createAgentHarnessControlServer,
  reportAgentControlError,
} from '../harness/harness-control';

/**
 * Config for `bindAgentHarnessRealtime`: the harness control settings plus `authorize`, which
 * runs on every browser request and decides access.
 */
export interface AgentHarnessRealtimeConfig<IDENTITY, CONTEXT>
  extends AgentHarnessControlServerConfig {
  /**
   * Verify identity, conversation access and user-supplied file/metadata policy on EVERY
   * request. The events of an attached conversation are delivered under the grant the
   * latest successful request created, without one call per event; the binding's
   * `revoke()` ends that grant, and the next event is delivered only if this hook
   * answers again for an `operation: 'snapshot'` request of that conversation.
   * If revoked while deciding, the hook can run up to three times for the same
   * request under one deadline. Keep side effects idempotent by request identity.
   */
  authorize(input: {
    identity: IDENTITY;
    request: AgentBrowserRequest;
    /**
     * `delivery` when the check guards an event that is about to be sent and no
     * request of the browser is involved; `request` is a `snapshot` request the
     * browser itself made, or any other operation.
     */
    source: 'request' | 'delivery';
    signal: AbortSignal;
  }): { context: CONTEXT } | null | Promise<{ context: CONTEXT } | null>;
  maxPendingRequests?: number;
  authorizationTimeoutMs?: number;
}

/**
 * Handle returned by `bindAgentHarnessRealtime`: `close()` unbinds, `revoke()` withdraws a
 * conversation's access.
 */
export interface AgentHarnessRealtimeBinding<IDENTITY> {
  close(): void;
  /**
   * Signal that access to a conversation may have been withdrawn. The delivery grant of
   * every matching socket (all sockets when `matches` is omitted) is dropped; the next
   * event of that conversation is re-authorized, and a refusal detaches it and tells the
   * browser with an `access-denied` delivery. A request is always authorized on arrival.
   */
  revoke(conversationId: string, matches?: (identity: IDENTITY) => boolean): void;
}

interface SocketGrants<IDENTITY> {
  identity: IDENTITY;
  /** Conversations whose events may be delivered without asking the hook again. */
  granted: Set<string>;
  /**
   * The authorizations in flight, by conversation. A revoke marks each of them, so one
   * that began before it cannot grant; an entry lives only while its authorization
   * runs, so a revoke of a conversation this socket is not authorizing leaves nothing.
   */
  authorizing: Map<string, Set<{ revoked: boolean }>>;
}

const AUTHORIZATION_ATTEMPTS = 3;

type Decision<CONTEXT> = { context: CONTEXT } | null | 'unstable';

/**
 * Only consume a result that survived the last revoke. Dispatch in the same
 * turn as the freshness check: even awaiting an already resolved answer here
 * gives a revoke a chance to overtake it. The deadline covers the checks only.
 */
function socketAuthorization<IDENTITY, CONTEXT>(
  grants: SocketGrants<IDENTITY>,
  config: AgentHarnessRealtimeConfig<IDENTITY, CONTEXT>,
  timeoutMs: number,
  report: (error: unknown) => void,
) {
  return async function authorize<T>(
    request: AgentBrowserRequest,
    source: 'request' | 'delivery',
    cancelled: () => boolean,
    consume: (decision: Decision<CONTEXT>) => T | Promise<T>,
  ): Promise<T> {
    const { conversationId } = request;
    const attempt = { revoked: false };
    const inFlight = grants.authorizing.get(conversationId) ?? new Set();
    grants.authorizing.set(conversationId, inFlight);
    inFlight.add(attempt);
    try {
      const dispatched = await withSignalDeadline(
        timeoutMs,
        undefined,
        () => new Error('Agent authorization timed out'),
        async (deadline) => {
          for (let n = 0; n < AUTHORIZATION_ATTEMPTS; n++) {
            attempt.revoked = false;
            const settled = new AbortController();
            const { signal } = linkAbortSignals(deadline, settled.signal);
            let answer: { context: CONTEXT } | null;
            try {
              answer = await raceAbort(
                Promise.resolve().then(() =>
                  config.authorize({
                    identity: grants.identity,
                    request,
                    source,
                    signal,
                  }),
                ),
                signal,
              );
              // An untyped hook that falls through must never grant a stream.
              if (
                answer !== null &&
                (typeof answer !== 'object' || !('context' in answer))
              )
                throw new TypeError(
                  'Agent authorization must return { context } or null',
                );
            } catch (error) {
              report(error);
              return { result: consume(null) };
            } finally {
              settled.abort();
            }
            if (cancelled() || !attempt.revoked) return { result: consume(answer) };
          }
          report(new Error('Agent authorization was revoked on every attempt'));
          return { result: consume('unstable') };
        },
      );
      return dispatched.result;
    } finally {
      inFlight.delete(attempt);
      if (inFlight.size === 0) grants.authorizing.delete(conversationId);
    }
  };
}

type EventDelivery = Extract<AgentControlDelivery, { type: 'event' }>;

/**
 * Bind the canonical control server to an existing, application-owned Socket.IO server.
 */
export function bindAgentHarnessRealtime<CONTEXT, IDENTITY>(
  harness: HeadlessAgentHarness<CONTEXT>,
  handle: RealtimeServerHandle<IDENTITY>,
  config: AgentHarnessRealtimeConfig<IDENTITY, CONTEXT>,
): AgentHarnessRealtimeBinding<IDENTITY> {
  const maxPending = config.maxPendingRequests ?? 32;
  const authTimeout = config.authorizationTimeoutMs ?? 10_000;
  assertPositiveSafeInteger('maxPendingRequests', maxPending);
  assertTimerMs('authorizationTimeoutMs', authTimeout);
  const control = createAgentHarnessControlServer(harness, config);
  const realtime = bindRealtimeServer(agentControlRealtimeContract, handle);
  const cleanups = new Set<() => void>();
  const sockets = new Set<SocketGrants<IDENTITY>>();
  const unsubscribe = realtime.onConnection(({ raw, events }) => {
    let closed = false;
    const grants: SocketGrants<IDENTITY> = {
      get identity() {
        return raw.data;
      },
      granted: new Set(),
      authorizing: new Map(),
    };
    sockets.add(grants);
    const pending = new Set<{ conversationId: string; cancelled: boolean }>();
    const deciding = new Map<string, { batch: EventDelivery[]; done: Promise<void> }>();
    const report = (error: unknown) =>
      reportAgentControlError(config, error, 'agent control authorization failed');
    const authorize = socketAuthorization(grants, config, authTimeout, report);
    const detach = (conversationId: string) => {
      grants.granted.delete(conversationId);
      deciding.delete(conversationId);
      return connection.request({
        schemaVersion: 1,
        requestId: crypto.randomUUID(),
        operation: 'detach',
        conversationId,
      });
    };
    const authorizeBatch = (
      conversationId: string,
      batch: EventDelivery[],
    ): Promise<void> => {
      const cancelled = () => closed || deciding.get(conversationId)?.batch !== batch;
      const done = authorize<void>(
        {
          schemaVersion: 1,
          requestId: crypto.randomUUID(),
          operation: 'snapshot',
          conversationId,
        },
        'delivery',
        cancelled,
        (answer) => {
          if (cancelled()) return;
          deciding.delete(conversationId);
          if (answer === 'unstable') {
            events.emit('agent:delivery', {
              schemaVersion: 1,
              type: 'resync-required',
              reason: 'authorization-changed',
              conversationId,
            });
          } else if (answer === null) {
            void detach(conversationId);
            events.emit('agent:delivery', {
              schemaVersion: 1,
              type: 'access-denied',
              conversationId,
            });
          } else {
            grants.granted.add(conversationId);
            for (const [index, frame] of batch.entries()) {
              // Outgoing Socket.IO listeners can revoke synchronously during emit.
              if (closed) return;
              if (!grants.granted.has(conversationId))
                return authorizeBatch(conversationId, batch.slice(index));
              events.emit('agent:delivery', frame);
            }
          }
        },
      );
      deciding.set(conversationId, { batch, done });
      return done;
    };
    const connection = control.connect({
      id: raw.id,
      deliver(delivery) {
        const { conversationId } = delivery.event;
        if (closed) return;
        const active = deciding.get(conversationId);
        if (active) {
          active.batch.push(delivery);
          return active.done;
        }
        if (grants.granted.has(conversationId)) {
          events.emit('agent:delivery', delivery);
          return;
        }
        // Every queued write waits on this same promise, so the control
        // server's maxPendingEvents also bounds this batch.
        return authorizeBatch(conversationId, [delivery]);
      },
      onOverflow(delivery) {
        events.emit('agent:delivery', delivery);
        raw.disconnect(true);
      },
    });
    const offRequest = events.on('agent:control', (request, ack) => {
      const fail = (
        code: AgentControlErrorCode,
        message: string,
      ): AgentControlResponse => ({
        schemaVersion: 1,
        requestId: request.requestId,
        outcome: 'error',
        error: { code, message },
      });
      if (request.operation === 'detach') {
        grants.granted.delete(request.conversationId);
        for (const entry of pending)
          if (entry.conversationId === request.conversationId) entry.cancelled = true;
        // Detach immediately, even at capacity. Never repeat it after a new attach.
        deciding.delete(request.conversationId);
      }
      const detached =
        request.operation === 'detach' ? connection.request(request) : undefined;
      if (pending.size >= maxPending) {
        ack(fail('REQUEST_CAPACITY', 'Too many agent requests are pending'));
        return;
      }
      const entry = { conversationId: request.conversationId, cancelled: false };
      pending.add(entry);
      const cancelled = () => closed || entry.cancelled;
      void authorize(request, 'request', cancelled, (allowed) => {
        if (entry.cancelled)
          return fail('REQUEST_CANCELLED', 'Agent request was detached');
        if (closed) return fail('CONNECTION_CLOSED', 'Connection is closed');
        if (allowed === 'unstable')
          return fail(
            'REQUEST_CANCELLED',
            'Agent access changed repeatedly; retry the request',
          );
        if (!allowed) {
          if (!detached) void detach(request.conversationId);
          return fail('FORBIDDEN', 'Agent access denied');
        }
        if (detached) return detached;
        grants.granted.add(request.conversationId);
        return connection.request(
          request.operation === 'submit' ||
            request.operation === 'respond-approval' ||
            request.operation === 'respond-input' ||
            request.operation === 'set-permission-mode'
            ? { ...request, context: allowed.context }
            : request,
        );
      })
        .then(ack)
        .catch(report)
        .finally(() => {
          pending.delete(entry);
        });
    });
    const close = () => {
      if (closed) return;
      closed = true;
      sockets.delete(grants);
      offRequest();
      raw.off('disconnect', close);
      connection.close();
      cleanups.delete(close);
    };
    raw.on('disconnect', close);
    cleanups.add(close);
  });
  return {
    revoke(conversationId, matches) {
      for (const socket of sockets) {
        if (matches && !matches(socket.identity)) continue;
        socket.granted.delete(conversationId);
        for (const attempt of socket.authorizing.get(conversationId) ?? [])
          attempt.revoked = true;
      }
    },
    close() {
      unsubscribe();
      for (const close of cleanups) close();
      control.close();
    },
  };
}
