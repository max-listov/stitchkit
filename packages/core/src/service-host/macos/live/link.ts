/** The line to the running app: it gets new code and says whether it took it. */
import { rm } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { z } from 'zod';
import { raceAbort } from '../../../internal/abort-race';

const MAX_LINE = 4 * 1024 * 1024;

const FromAppSchema = z.union([
  /** The first line: who is there. */
  z.object({ pid: z.number().int().positive() }),
  z.object({ loaded: z.boolean(), reason: z.string().optional() }),
  /** The last line before it ends: what the next one goes on with. */
  z.object({ state: z.unknown(), windows: z.number().int().nonnegative() }),
]);

export interface RunningApp {
  readonly pid: number;
  /** Resolves when it is gone. */
  readonly ended: Promise<void>;
  /** Hands over a library with new bodies; a refusal says why. */
  load(library: string): Promise<string | undefined>;
  /** Shows why the last build failed, or takes that away. */
  tell(problem: string | null): void;
  /** Asks it to end, and answers what the next one goes on with. */
  leave(): Promise<{ state: unknown; windows: number } | undefined>;
}

export interface AppLink {
  readonly socketPath: string;
  /** Waits for the next app that calls, and gives it the state of the one before. */
  next(state: unknown, signal: AbortSignal): Promise<RunningApp>;
  close(): Promise<void>;
}

export async function openAppLink(input: {
  readonly socketPath: string;
  readonly answerTimeoutMs: number;
}): Promise<AppLink> {
  const { socketPath, answerTimeoutMs } = input;
  let waiting: ((app: RunningApp) => void) | undefined;
  let handedOver: unknown = null;

  function attend(socket: Socket): void {
    const { promise: ended, resolve: end } = Promise.withResolvers<void>();
    let rest = '';
    let answer:
      | ((message: z.infer<typeof FromAppSchema> | undefined) => void)
      | undefined;
    const send = (message: Record<string, unknown>) =>
      socket.write(`${JSON.stringify(message)}\n`);
    /** One question at a time; no answer in time is `undefined`. */
    const ask = (message: Record<string, unknown>) =>
      new Promise<z.infer<typeof FromAppSchema> | undefined>((resolve) => {
        const timer = setTimeout(() => answer?.(undefined), answerTimeoutMs);
        answer = (given) => {
          clearTimeout(timer);
          answer = undefined;
          resolve(given);
        };
        send(message);
      });
    const greet = (pid: number) => {
      const resolve = waiting;
      if (!resolve) return void socket.destroy();
      waiting = undefined;
      send({ state: handedOver });
      resolve({
        pid,
        ended,
        async load(library) {
          const given = await ask({ load: library });
          if (given && 'loaded' in given)
            return given.loaded ? undefined : (given.reason ?? 'refused');
          return 'the app did not answer';
        },
        tell: (problem) => void send({ problem }),
        async leave() {
          const given = await ask({ leave: true });
          return given && 'windows' in given ? given : undefined;
        },
      });
    };
    socket.setEncoding('utf8');
    socket.on('data', (part: string) => {
      rest += part;
      if (rest.length > MAX_LINE) return void socket.destroy();
      const lines = rest.split('\n');
      rest = lines.pop() ?? '';
      for (const line of lines) {
        const message = FromAppSchema.safeParse(parsed(line)).data;
        if (!message) return void socket.destroy();
        if ('pid' in message) greet(message.pid);
        else answer?.(message);
      }
    });
    socket.on('error', () => undefined);
    socket.on('close', () => {
      answer?.(undefined);
      end();
    });
  }

  const server = createServer(attend);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });

  return {
    socketPath,
    async next(state, signal) {
      const call = Promise.withResolvers<RunningApp>();
      handedOver = state;
      waiting = call.resolve;
      try {
        return await raceAbort(call.promise, signal);
      } finally {
        // An app that calls after nobody waits is turned away.
        if (waiting === call.resolve) waiting = undefined;
      }
    },
    async close() {
      server.close();
      await rm(socketPath, { force: true });
    },
  };
}

function parsed(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}
