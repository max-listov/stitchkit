import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createGeoIpResolver,
  createMaxMindGeoIpLoader,
  type GeoIpDatabase,
  type GeoIpReader,
} from '../src/entrypoints/geo';
import { resourceContext } from './session-delivery-fixture';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-17T08:00:00Z');

/** A fake generation per revision, each built `builtDaysAgo[revision]` days before `NOW`. */
function agedLoader(builtDaysAgo: Record<string, number>, current: { revision: string }) {
  const closed: string[] = [];
  return {
    closed,
    loader: {
      revision: () => current.revision,
      open: (_paths: unknown, revision: string): GeoIpReader => {
        const database: GeoIpDatabase = {
          path: `/geo/${revision}/GeoLite2-City.mmdb`,
          type: 'GeoLite2-City',
          builtAt: NOW - (builtDaysAgo[revision] ?? 0) * DAY_MS,
        };
        return {
          databases: { city: database },
          lookup: () => ({ country: { iso_code: revision } }),
          close: () => {
            closed.push(revision);
          },
        };
      },
    },
  };
}

describe('GeoIP database freshness', () => {
  test('a database built more than freshness.maxAgeMs ago is refused and the last good one keeps serving', async () => {
    const current = { revision: 'fresh' };
    const { loader, closed } = agedLoader(
      { fresh: 1, stale: 9, ahead: -1, old: 30 },
      current,
    );
    const errors: unknown[] = [];
    const resolver = createGeoIpResolver({
      paths: {},
      loader,
      reload: false,
      clock: () => NOW,
      onError: (error) => errors.push(error),
    });
    try {
      await resolver.start(resourceContext());
      expect(resolver.snapshot()).toStrictEqual({
        state: 'ready',
        revision: 'fresh',
        loadedAt: NOW,
        databases: {
          city: {
            path: '/geo/fresh/GeoLite2-City.mmdb',
            type: 'GeoLite2-City',
            builtAt: NOW - DAY_MS,
          },
        },
      });

      // The default limit is 8 days: a 9-day-old file is a dead updater, refused and closed.
      current.revision = 'stale';
      expect(await resolver.reload()).toBe(false);
      expect(closed).toEqual(['stale']);
      const kept = resolver.snapshot();
      expect([kept.state, kept.revision, kept.databases?.city?.builtAt]).toEqual([
        'ready',
        'fresh',
        NOW - DAY_MS,
      ]);
      expect(kept.reloadError).toContain('/geo/stale/GeoLite2-City.mmdb is stale');
      expect(await resolver.resolve('8.8.8.8')).toEqual({ countryCode: 'fresh' });

      current.revision = 'ahead';
      expect(await resolver.reload()).toBe(false);
      expect(resolver.snapshot().reloadError).toContain('was built in the future');
      expect(errors).toHaveLength(2);
    } finally {
      await resolver.close?.(resourceContext());
    }

    // Nothing good loaded yet: a stale start is `unavailable`, not a ready resolver over old data.
    current.revision = 'old';
    const cold = createGeoIpResolver({
      paths: {},
      loader,
      reload: false,
      clock: () => NOW,
      freshness: { maxAgeMs: 29 * DAY_MS },
    });
    await cold.start(resourceContext());
    expect(cold.snapshot().state).toBe('unavailable');
    expect(cold.snapshot().reloadError).toContain('is stale');
    expect(await cold.resolve('8.8.8.8')).toBeNull();

    // The limit is load-bearing: the same file passes under a longer one, and with no check.
    for (const freshness of [{ maxAgeMs: 31 * DAY_MS }, false as const]) {
      const lenient = createGeoIpResolver({
        paths: {},
        loader,
        reload: false,
        clock: () => NOW,
        freshness,
      });
      await lenient.start(resourceContext());
      expect(lenient.snapshot()).toMatchObject({ state: 'ready', revision: 'old' });
      await lenient.close?.(resourceContext());
    }
  });

  test('files that age in place past freshness.maxAgeMs mark the snapshot last-known-good', async () => {
    const current = { revision: 'one' };
    const { loader } = agedLoader({ one: 1 }, current);
    let now = NOW;
    const errors: unknown[] = [];
    const resolver = createGeoIpResolver({
      paths: {},
      loader,
      reload: false,
      clock: () => now,
      freshness: { maxAgeMs: 2 * DAY_MS },
      onError: (error) => errors.push(error),
    });
    try {
      await resolver.start(resourceContext());
      expect(resolver.snapshot().reloadError).toBeUndefined();
      now += 2 * DAY_MS;
      expect(await resolver.reload()).toBe(false);
      // Asserted field by field: Bun's `toMatchObject` writes an asymmetric matcher into the
      // object it checks, even a frozen one, which would change the snapshot under test.
      const aged = resolver.snapshot();
      expect([aged.state, aged.revision]).toEqual(['ready', 'one']);
      expect(aged.reloadError).toContain('is stale');
      // Reported once, not on every tick, and lookups still answer from the files.
      expect(await resolver.reload()).toBe(false);
      expect(errors).toHaveLength(1);
      expect(await resolver.resolve('8.8.8.8')).toEqual({ countryCode: 'one' });
    } finally {
      await resolver.close?.(resourceContext());
    }
  });

  test('a freshness.maxAgeMs that is not a positive integer is refused where it is taken', () => {
    for (const maxAgeMs of [0, -1, 1.5, Number.NaN]) {
      expect(() =>
        createGeoIpResolver({
          paths: {},
          loader: { revision: () => null, open: () => ({ lookup: () => null }) },
          freshness: { maxAgeMs },
        }),
      ).toThrow('GeoIP freshness maxAgeMs must be a positive safe integer');
    }
  });
});

describe('GeoIP reload and identity', () => {
  test('the reload timer re-reads every 60 s by default and never with reload: false', async () => {
    // Spied, not replaced: the real timers start, `close()` clears them, and the spy keeps their periods.
    const setIntervalSpy = spyOn(globalThis, 'setInterval');
    const loader = { revision: () => 'one', open: () => ({ lookup: () => null }) };
    const byDefault = createGeoIpResolver({ id: 'geo-default', paths: {}, loader });
    const explicit = createGeoIpResolver({
      paths: {},
      loader,
      reload: { intervalMs: 5_000 },
    });
    const never = createGeoIpResolver({ paths: {}, loader, reload: false });
    const resolvers = [byDefault, explicit, never];
    try {
      for (const resolver of resolvers) {
        await resolver.start(resourceContext());
        await resolver.activate?.(resourceContext());
      }
      expect(byDefault.id).toBe('geo-default');
      expect(never.id).toBe('geoip');
      expect(setIntervalSpy.mock.calls.map((call) => call[1])).toEqual([60_000, 5_000]);
    } finally {
      setIntervalSpy.mockRestore();
      for (const resolver of resolvers) await resolver.close?.(resourceContext());
    }
  });
});

describe('MaxMind database types', () => {
  const directories: string[] = [];
  afterEach(async () => {
    await Promise.all(
      directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
    );
  });

  async function open(types: { city: unknown; asn?: unknown }) {
    const directory = await mkdtemp(join(tmpdir(), 'stitchkit-geo-types-'));
    directories.push(directory);
    const paths = {
      city: join(directory, 'city.mmdb'),
      asn: join(directory, 'asn.mmdb'),
    };
    await Promise.all([writeFile(paths.city, 'city'), writeFile(paths.asn, 'asn')]);
    const closed: string[] = [];
    const builtAt = new Date(NOW - DAY_MS);
    const loader = createMaxMindGeoIpLoader({
      loadPeer: async () => ({
        open: async (path: string) => {
          const declared = path === paths.city ? types.city : types.asn;
          return {
            metadata:
              declared === undefined
                ? undefined
                : { databaseType: declared, buildEpoch: builtAt },
            get: () => null,
            close: () => closed.push(path),
          };
        },
      }),
    });
    const selected = types.asn === undefined ? { city: paths.city } : paths;
    const revision = await loader.revision(selected);
    if (revision === null) throw new Error('expected a GeoIP fixture revision');
    const result = await Promise.resolve(loader.open(selected, revision)).then(
      (reader) => ({ reader }),
      (error: unknown) => ({ error: String(error) }),
    );
    return { paths, closed, result };
  }

  test('the MaxMind loader refuses a path whose file declares another database type', async () => {
    const accepted = await open({ city: 'GeoIP2-City', asn: 'GeoLite2-ASN' });
    if (!('reader' in accepted.result)) throw new Error(accepted.result.error);
    expect(accepted.result.reader.databases).toStrictEqual({
      city: { path: accepted.paths.city, type: 'GeoIP2-City', builtAt: NOW - DAY_MS },
      asn: { path: accepted.paths.asn, type: 'GeoLite2-ASN', builtAt: NOW - DAY_MS },
    });
    const cityOnly = await open({ city: 'GeoLite2-City' });
    if (!('reader' in cityOnly.result)) throw new Error(cityOnly.result.error);
    expect(Object.keys(cityOnly.result.reader.databases ?? {})).toEqual(['city']);

    const swapped = await open({ city: 'GeoLite2-ASN', asn: 'GeoLite2-City' });
    expect(swapped.result).toEqual({
      error: expect.stringContaining('is GeoLite2-ASN, not a City database'),
    });
    expect(swapped.closed).toEqual([swapped.paths.city]);
    const country = await open({ city: 'GeoLite2-Country' });
    expect(country.result).toEqual({
      error: expect.stringContaining('is GeoLite2-Country, not a City database'),
    });
    const wrongAsn = await open({ city: 'GeoLite2-City', asn: 'GeoLite2-City' });
    expect(wrongAsn.result).toEqual({
      error: expect.stringContaining('is GeoLite2-City, not an ASN database'),
    });
    expect(wrongAsn.closed.sort()).toEqual(
      [wrongAsn.paths.asn, wrongAsn.paths.city].sort(),
    );
    const unreadable = await open({ city: undefined });
    expect(unreadable.result).toEqual({
      error: expect.stringContaining('has no readable metadata'),
    });
  });
});
