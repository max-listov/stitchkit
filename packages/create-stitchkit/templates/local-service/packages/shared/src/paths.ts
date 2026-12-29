import { join } from 'node:path';
import { programFolders } from 'stitchkit/program';
import { identity } from './identity';

/**
 * Everything the service and its programs keep on disk, under one private directory. This reads no
 * variable: the client runs inside other products, and a `STATE_DIR` there is theirs.
 */
export function statePaths(directory = defaultStateDirectory()) {
  return {
    directory,
    database: join(directory, 'service.sqlite'),
    /** Programs with a key connect here. */
    programSocket: join(directory, 'service.sock'),
    /** The owner decides here. */
    ownerSocket: join(directory, 'owner.sock'),
  };
}

export type StatePaths = ReturnType<typeof statePaths>;

/** Short on purpose: the path of a Unix socket has room for 103 bytes. */
function defaultStateDirectory(): string {
  return programFolders({ name: identity.slug, kind: 'user' }).state;
}
