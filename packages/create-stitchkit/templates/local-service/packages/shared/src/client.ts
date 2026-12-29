import { join } from 'node:path';
import { ApiError } from 'stitchkit/http';
import { followLiveFeed, type LiveFeedReader } from 'stitchkit/live';
import {
  connectLocalService,
  programKeyPath,
  type SentCommand,
  sendCommand,
} from 'stitchkit/local-service';
import { z } from 'zod';
import { type Change, type Policy, type State, serviceContract } from './contract';
import { statePaths } from './paths';

export interface AppClientOptions {
  /** The name of the program: the owner reads it, and its key is kept under it. */
  readonly name: string;
  /** What it wants to do. More than looking waits for the owner. */
  readonly policy?: Policy;
  /** Where the service keeps its state, when that is not the usual place: a test, a second copy. */
  readonly stateDirectory?: string | undefined;
}

/** The service throws a command that did not succeed, with its outcome in the details. */
const isOutcome = (error: unknown) =>
  ApiError.is(error) &&
  z.object({ outcome: z.string() }).safeParse(error.details).success;

/**
 * A program's client of the service on this machine. It opens nothing before the first call, which
 * also gets the program its key.
 */
export function createAppClient({ name, policy, stateDirectory }: AppClientOptions) {
  const paths = statePaths(stateDirectory);
  const connection = connectLocalService({
    socketPath: paths.programSocket,
    keyPath: programKeyPath(join(paths.directory, 'clients'), name),
    contracts: { service: serviceContract },
    register: async ({ service }) => {
      const { key } = await service.connect({ name, ...(policy && { policy }) });
      return key;
    },
  });
  const { service } = connection.clients;
  return {
    /** Every operation as it is in the contract. */
    service,
    /** Switches once, also when the connection breaks on the way. `unknown`: look, do not repeat. */
    set: (change: Change): Promise<SentCommand<Change>> =>
      sendCommand((requestId) => service.set({ ...change, requestId }), { isOutcome }),
    /** The switches, kept current until `close`. */
    follow: (): LiveFeedReader<State> =>
      followLiveFeed<State, Change>({
        open: (signal) => service.watch.withOptions({ signal }),
        apply: (state, change) => ({
          switches: { ...state.switches, [change.name]: change.on },
        }),
      }),
    /** The connection itself, for a client made elsewhere: the command line and the MCP server. */
    fetch: connection.fetch,
    close: connection.close,
  };
}
export type AppClient = ReturnType<typeof createAppClient>;
