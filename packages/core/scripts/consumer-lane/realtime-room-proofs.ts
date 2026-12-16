import type { InstalledConsumerProof } from './installed-proof-contract';

/**
 * Two participants of one room through every loss the realtime guide describes, on the installed
 * package: once with its own client, and once with the client of the previous published release.
 */
export const realtimeRoomProofs: InstalledConsumerProof[] = [
  {
    id: 'realtime-rooms',
    fixture: 'declarations',
    entry: 'realtime-rooms.ts',
    files: [],
    peers: ['zod', '@socket.io/bun-engine', 'socket.io', 'socket.io-client'],
    platforms: ['linux', 'darwin'],
    runtimes: ['bun'],
    kind: 'runtime',
    marker: 'packed realtime rooms: ok',
  },
];
