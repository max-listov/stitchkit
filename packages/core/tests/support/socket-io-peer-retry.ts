import { join } from 'node:path';
import { z } from 'zod';
import { defineRealtimeContract } from '../../src/entrypoints';
import { createServer } from '../../src/server/bun';
import { bindRealtimeServer } from '../../src/server/realtime';
import { createSocketIOServer } from '../../src/server/socket-io';
import { trackProcess } from './process-reaper';

export const peerRetryContract = defineRealtimeContract({
  serverToClient: {
    pong: { args: z.tuple([z.object({ n: z.number() })]) },
  },
  clientToServer: {
    ping: { args: z.tuple([z.object({ n: z.number() })]) },
  },
});

export type ConnectErrorReport = { message: string; data?: unknown; terminal: boolean };

export const ROOT_ENTRY = join(import.meta.dir, '../../src/entrypoints/index.ts');

export async function startPeerRetryServer(): Promise<{
  url: string;
  close(): Promise<void>;
}> {
  const sock = await createSocketIOServer({ cors: { origin: '*' } });
  const realtime = bindRealtimeServer(peerRetryContract, sock);
  realtime.onConnection(({ events }) => {
    events.on('ping', (payload) => {
      events.emit('pong', { n: payload.n + 1 });
    });
  });
  const server = createServer({ port: 0, socket: sock });
  return {
    url: `http://localhost:${server.port}`,
    close: async () => {
      await server.shutdown({ gracePeriodMs: 0 });
    },
  };
}

export function whenConnected(client: {
  onConnectionChange(listener: (connected: boolean) => void): () => void;
}): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      off();
      reject(new Error('timed out waiting for realtime connection'));
    }, 2_000);
    const off = client.onConnectionChange((connected) => {
      if (connected) {
        clearTimeout(timer);
        off();
        resolve();
      }
    });
  });
}

export async function runBunProbe(
  script: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([process.execPath, '-e', script], {
    cwd: join(import.meta.dir, '../..'),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  trackProcess(proc.pid);
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}
