import type { SystemStatus } from '@app/shared';
import { systemContract } from '@app/shared';
import { implement } from 'stitchkit/server';
import type { Feature } from './feature';

export interface System extends Feature {
  /** Tells every open page that this process is about to end. */
  stopping(): void;
}

/** What this process says about itself: the one feature a new project starts with. */
export function openSystem(): System {
  let current: SystemStatus = { status: 'ok' };
  const listeners = new Set<() => void>();
  return {
    service: implement(systemContract, { status: () => current }),
    reads: ['status'],
    watched: [
      {
        action: 'status',
        read: () => current,
        onChange: (changed) => {
          listeners.add(changed);
          return () => listeners.delete(changed);
        },
      },
    ],
    stopping() {
      current = { status: 'stopping' };
      for (const changed of listeners) changed();
    },
  };
}
