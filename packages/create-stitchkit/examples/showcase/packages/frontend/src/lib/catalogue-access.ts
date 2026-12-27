import { serviceSurfacesAreOpen } from '@app/config/variables';
import { env } from '@/env';

/** Whether the catalogue answers; read where a request is served, never while building. */
export function catalogueIsOpen(): boolean {
  return serviceSurfacesAreOpen(env);
}
