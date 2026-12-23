import { createJsonLogger } from 'stitchkit/observability';
import type { Env } from './env';

/** The process journal: one JSON line per event on standard output. */
export function createLog(env: Pick<Env, 'LOG_LEVEL'>) {
  return createJsonLogger({ level: env.LOG_LEVEL });
}

export type Log = ReturnType<typeof createLog>;
