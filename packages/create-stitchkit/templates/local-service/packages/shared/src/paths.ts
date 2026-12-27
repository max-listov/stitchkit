import { join } from 'node:path';
import { programFolders } from 'stitchkit/program';
import { requestedStateDirectory } from './env';
import { identity } from './identity';

/** Everything the service and its programs keep on disk, under one private directory. */
export function statePaths(
  directory = requestedStateDirectory() ?? defaultStateDirectory(),
) {
  return {
    directory,
    database: join(directory, 'service.sqlite'),
    /** Programs with a key connect here. */
    programSocket: join(directory, 'service.sock'),
    /** The owner decides here. */
    ownerSocket: join(directory, 'owner.sock'),
    programKey: (program: string) => join(directory, 'clients', `${program}.key`),
  };
}

export type StatePaths = ReturnType<typeof statePaths>;

/** Short on purpose: the path of a Unix socket has room for 103 bytes. */
function defaultStateDirectory(): string {
  return programFolders({ name: identity.slug, kind: 'user' }).state;
}
