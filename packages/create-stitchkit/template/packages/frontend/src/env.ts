import { serviceSurfacesAreOpen } from '@app/config/variables';
import { webEnv } from './env-definition';

/**
 * The web role's environment. `next.config.ts` checked it and gave the Next
 * process the root `.env`'s declared values, a value the process was given
 * winning over the file.
 */
export const env = webEnv.load();

/** Whether the catalogue and the OpenAPI document answer; read where a request is served. */
export function catalogueIsOpen(): boolean {
  return serviceSurfacesAreOpen(env);
}
