import { createWatchHub } from 'stitchkit/application';
import { watchContract } from 'stitchkit/live';
import { bindRealtimeServer, type RealtimeServerHandle } from 'stitchkit/server';
import type { Feature } from './feature';

/** Serves the watched reads of every feature over the one socket. */
export function bindLive(features: readonly Feature[], handle: RealtimeServerHandle) {
  const reads = new Map(
    features.flatMap(({ service, watched = [] }) =>
      watched.map((read) => [`${service.prefix}/${read.action}`, read]),
    ),
  );
  const readAt = (name: string) => {
    const read = reads.get(name);
    // Refused rather than ignored: a read that never wakes is a page that stops
    // updating with nothing to show for it.
    if (!read) throw new Error(`No feature lets a browser watch ${name}`);
    return read;
  };

  const realtime = bindRealtimeServer(watchContract, handle, {
    onRejected: ({ event, reason }) => {
      // Said here, where it was refused. Silence is how two versions of an
      // application go on talking past each other.
      console.warn(`Realtime frame refused: ${event} (${reason})`);
    },
  });

  const hub = createWatchHub({
    read: async ({ operation }) =>
      readAt(`${operation.service}/${operation.action}`).read(),
    watchable: ({ service, action }) => reads.has(`${service}/${action}`),
    invalidatedBy: ({ service, action }) => [`${service}/${action}`],
    subscribe: (name, changed) => readAt(name).onChange(changed),
    // A page watches a handful of questions. The limit turns a mistake in a page
    // into a refusal instead of a leak.
    maxWatchesPerSubscriber: 32,
    // A page that comes back within this time finds the answer warm.
    holdMs: 30_000,
  });

  realtime.onConnection(({ raw, events }) => {
    const watcher = hub.attach({
      value: (frame) => events.emit('stitchkit.watch.value', frame),
      state: (frame) => events.emit('stitchkit.watch.state', frame),
    });
    events.on('stitchkit.watch.open', (payload, acknowledge) => {
      acknowledge(watcher.open(payload.key, payload.args));
    });
    events.on('stitchkit.watch.close', (payload) => watcher.close(payload.key));
    // Without this the server goes on reading for a browser that closed its tab.
    raw.on('disconnect', () => watcher.detach());
  });

  return hub;
}
