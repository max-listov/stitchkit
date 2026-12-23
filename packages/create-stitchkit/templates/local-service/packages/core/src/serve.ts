import { mkdirSync } from 'node:fs';
import { statePaths } from '@app/shared';
import { keepServiceLogShort } from 'stitchkit/local-service';
import { serveNode } from 'stitchkit/node';
import { createServer } from 'stitchkit/server';
import { createAccess } from './access';
import { openDatabase } from './database';
import type { Env } from './env';
import { createLog } from './log';
import { ownerCheck, ownerService } from './owner-service';
import { programService } from './program-service';
import { createSwitches } from './switches';

/** Starts the service and answers with the way to stop it. */
export async function serve(env: Env) {
  const log = createLog(env);
  // Set for the installed service on a Mac: launchd never cuts the log it writes.
  const stopLogUpkeep = env.LOG_FILE
    ? keepServiceLogShort({ path: env.LOG_FILE })
    : undefined;
  const paths = statePaths(env.STATE_DIR);
  mkdirSync(paths.directory, { recursive: true, mode: 0o700 });
  const db = openDatabase(paths.database);
  const access = createAccess(db, log);
  const switches = createSwitches(db);
  // What a program may see goes with its policy, also while it reads.
  access.clients.onChange(() => switches.feed.refresh());

  // What the last process left open is settled before anybody may ask again.
  const commands = access.receipts.recover();
  const calls = access.journal.recover();
  if (calls > 0)
    log.warn('The last process stopped in the middle', { calls, ...commands });

  const programs = createServer({
    unix: { path: paths.programSocket, mode: 0o600 },
    services: [programService(access, switches)],
  });
  // `serveNode` and not `createServer`: only it knows which process is calling.
  const owner = await serveNode({
    unix: { path: paths.ownerSocket, mode: 0o600 },
    services: [ownerService(access, ownerCheck(env.OWNER_TEAM_ID))],
  });
  log.info('The service is ready', { directory: paths.directory });

  return {
    log,
    async stop() {
      switches.feed.close();
      access.feed.close();
      await Promise.all([programs.shutdown(), owner.shutdown()]);
      db.close();
      stopLogUpkeep?.();
    },
  };
}
