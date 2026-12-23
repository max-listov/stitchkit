/**
 * Periodic session re-admission sweep for `createSocketIOServer`.
 *
 * Uses a non-overlapping recursive `setTimeout` (unref'd so it cannot hold a
 * process open), snapshots connected sockets per tick, isolates per-socket
 * errors so one failing check never aborts the sweep, invokes `onRevoked`
 * safely, and disconnects revoked peers at the transport level (`disconnect(true)`).
 */
import type { DefaultEventsMap, Server as SocketIOServer } from 'socket.io';
import type { SocketEventMap } from '../browser/socket-io';
import { assertTimerMs } from '../internal/deadline';
import type { SocketIOReadmitConfig } from './socket-io-config';

/** Stop handle returned by {@link attachSocketReadmit}. */
export interface SocketReadmitHandle {
  stop(): void;
}

/** Attach a periodic re-admission sweep to a Socket.IO server instance. */
export function attachSocketReadmit<
  TServerEvents extends SocketEventMap,
  TClientEvents extends SocketEventMap,
  TData,
>(
  io: SocketIOServer<TClientEvents, TServerEvents, DefaultEventsMap, TData>,
  config: SocketIOReadmitConfig<TData>,
): SocketReadmitHandle {
  assertTimerMs('SocketIOServerConfig.readmit.intervalMs', config.intervalMs);
  if (typeof config.check !== 'function') {
    throw new TypeError(
      '[stitchkit] SocketIOServerConfig.readmit.check must be a function',
    );
  }

  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const schedule = (): void => {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = undefined;
      void sweep();
    }, config.intervalMs);
    timer.unref?.();
  };

  const sweep = async (): Promise<void> => {
    if (stopped) return;
    const sockets = [...io.sockets.sockets.values()];
    for (const socket of sockets) {
      if (stopped) return;
      if (!socket.connected) continue;
      let admitted = false;
      let checkError: unknown;
      let threw = false;
      try {
        admitted =
          (await config.check(socket.data, {
            socketId: socket.id,
            handshake: socket.handshake,
          })) === true;
      } catch (error) {
        threw = true;
        checkError = error;
      }
      if (stopped || !socket.connected) continue;
      if (!admitted) {
        try {
          config.onRevoked?.({
            socketId: socket.id,
            identity: socket.data,
            reason: threw ? 'error' : 'revoked',
            ...(threw ? { error: checkError } : {}),
          });
        } catch {
          // Observer errors must never prevent evicting a revoked socket.
        } finally {
          socket.disconnect(true);
        }
      }
    }
    schedule();
  };

  schedule();

  return {
    stop() {
      stopped = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
  };
}
