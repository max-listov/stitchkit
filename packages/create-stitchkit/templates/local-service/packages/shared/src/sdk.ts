import { ApiError } from 'stitchkit/http';
import { followLiveFeed, type LiveFeedReader } from 'stitchkit/live';
import {
  connectLocalService,
  type SentCommand,
  sendCommand,
} from 'stitchkit/local-service';
import { z } from 'zod';
import { type Change, type Policy, type State, serviceContract } from './contract';
import { statePaths } from './paths';

export interface ConnectOptions {
  /** The name of the program: the owner reads it, and its key is kept under it. */
  readonly program: string;
  /** What it wants to do. More than looking waits for the owner. */
  readonly policy?: Policy;
  /** Another state directory than the default one, for tests and a second copy. */
  readonly stateDirectory?: string;
}

/** The service throws a command that did not succeed, with its outcome in the details. */
const isOutcome = (error: unknown) =>
  ApiError.is(error) &&
  z.object({ outcome: z.string() }).safeParse(error.details).success;

/** Connects a program to the service: one call, the first time and every time after it. */
export async function connect(options: ConnectOptions) {
  const paths = statePaths(options.stateDirectory);
  const { program, policy } = options;
  const connection = await connectLocalService({
    socketPath: paths.programSocket,
    keyPath: paths.programKey(program),
    contracts: { service: serviceContract },
    register: async ({ service }) => {
      const { key } = await service.connect({ name: program, ...(policy && { policy }) });
      return key;
    },
  });
  const { service } = connection.clients;
  return {
    service,
    /** Switches once, also when the connection breaks on the way. `unknown`: look, do not repeat. */
    set: (change: Change): Promise<SentCommand<Change>> =>
      sendCommand((requestId) => service.set({ ...change, requestId }), { isOutcome }),
    fetch: connection.fetch,
    /** The switches, kept current until `close`. */
    follow: (): LiveFeedReader<State> =>
      followLiveFeed<State, Change>({
        open: (signal) => service.watch.withOptions({ signal }),
        apply: (state, change) => ({
          switches: { ...state.switches, [change.name]: change.on },
        }),
      }),
    close: connection.close,
  };
}
