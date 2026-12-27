import { readEnvFile } from 'stitchkit/env/file';
import { applicationEnv } from './variables';

/** Reads the project's `.env` and validates every declared server variable on demand. */
export function loadServerEnv() {
  return applicationEnv.load({
    file: readEnvFile(new URL('../../../.env', import.meta.url)),
  });
}
