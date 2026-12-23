import { assertPositiveSafeInteger } from '../internal/positive-integer';
import type { GeoIpDatabase, GeoIpResolverOptions } from './types';

const DAY_MS = 24 * 60 * 60 * 1000;
/** A daily `geoipupdate` that missed a week is a failed updater, not a late one. */
export const DEFAULT_GEOIP_MAX_AGE_MS = 8 * DAY_MS;

/** The age limit `freshness` declares, checked once at construction; `undefined` is no limit. */
export function geoIpMaxAgeMs(
  freshness: GeoIpResolverOptions<unknown>['freshness'],
): number | undefined {
  if (freshness === false) return undefined;
  const maxAgeMs = freshness?.maxAgeMs ?? DEFAULT_GEOIP_MAX_AGE_MS;
  assertPositiveSafeInteger('GeoIP freshness maxAgeMs', maxAgeMs, RangeError);
  return maxAgeMs;
}

/** Why these files must not serve at `now`: one built in the future or longer than `maxAgeMs` ago. */
export function geoIpStaleness(
  databases: Readonly<Record<string, GeoIpDatabase>> | undefined,
  now: number,
  maxAgeMs: number | undefined,
): string | undefined {
  if (maxAgeMs === undefined || !databases) return undefined;
  for (const [key, database] of Object.entries(databases)) {
    if (!Number.isFinite(database.builtAt)) {
      return `GeoIP ${key} database ${database.path} has no build date`;
    }
    const builtAt = new Date(database.builtAt).toISOString();
    if (database.builtAt > now) {
      return `GeoIP ${key} database ${database.path} was built in the future (${builtAt})`;
    }
    if (now - database.builtAt > maxAgeMs) {
      const limit =
        maxAgeMs % DAY_MS === 0 ? `${maxAgeMs / DAY_MS} days` : `${maxAgeMs} ms`;
      return `GeoIP ${key} database ${database.path} is stale: built ${builtAt}, more than ${limit} ago`;
    }
  }
  return undefined;
}
