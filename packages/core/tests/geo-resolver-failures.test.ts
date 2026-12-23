import { describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApplication } from '../src/entrypoints/application';
import {
  createGeoIpResolver,
  createMaxMindGeoIpLoader,
  type GeoIpReader,
} from '../src/entrypoints/geo';
import { resourceContext } from './session-delivery-fixture';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-17T08:00:00Z');

describe('GeoIP resolver failures', () => {
  test('a required resolver refuses to start without its databases', async () => {
    let revision: string | null = null;
    const loader = {
      revision: () => revision,
      open: (): GeoIpReader => ({ lookup: () => ({ country: { iso_code: 'TH' } }) }),
    };
    const required = createGeoIpResolver({
      paths: {},
      loader,
      reload: false,
      required: true,
    });
    expect(required.required).toBe(true);
    const refusal = await required.start(resourceContext()).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(String(refusal)).toContain('GeoIP databases are required and none loaded');
    expect(refusal instanceof Error && String(refusal.cause)).toContain(
      'GeoIP database is unavailable',
    );
    await required.close?.(resourceContext());

    // The application does not come up without them.
    const application = createApplication({
      id: 'geo-required',
      resources: [
        createGeoIpResolver({ paths: {}, loader, reload: false, required: true }),
      ],
    });
    await expect(application.start()).rejects.toThrow('GeoIP databases are required');

    // Not required, the same absence starts `unavailable` and is optional in the graph.
    const optional = createGeoIpResolver({ paths: {}, loader, reload: false });
    expect(optional.required).toBe(false);
    await optional.start(resourceContext());
    expect(optional.snapshot().state).toBe('unavailable');
    await optional.close?.(resourceContext());

    // Required and present, it starts.
    revision = 'one';
    const present = createGeoIpResolver({
      paths: {},
      loader,
      reload: false,
      required: true,
    });
    await present.start(resourceContext());
    expect(present.snapshot().state).toBe('ready');
    await present.close?.(resourceContext());
  });

  test('a missing MaxMind file is named in the reason, path and code', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stitchkit-geo-missing-'));
    const city = join(directory, 'GeoLite2-City.mmdb');
    const asn = join(directory, 'GeoLite2-ASN.mmdb');
    await writeFile(city, 'city');
    const resolver = createGeoIpResolver({
      paths: { city, asn },
      reload: false,
      loader: createMaxMindGeoIpLoader({
        loadPeer: async () => ({
          open: async () => ({
            metadata: { databaseType: 'GeoLite2-City', buildEpoch: new Date() },
            get: () => null,
          }),
        }),
      }),
    });
    try {
      await resolver.start(resourceContext());
      expect(resolver.snapshot()).toMatchObject({
        state: 'unavailable',
        reloadError: `GeoIP database is unavailable: ${asn} (ENOENT)`,
      });
    } finally {
      await resolver.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('reloadErrorSince is when the current run of failures began', async () => {
    let now = NOW;
    let revision: string | null = null;
    const resolver = createGeoIpResolver({
      paths: {},
      reload: false,
      clock: () => now,
      loader: {
        revision: () => revision,
        open: (): GeoIpReader => {
          if (revision === 'broken') throw new Error('corrupt generation');
          return { lookup: () => null };
        },
      },
    });
    try {
      await resolver.start(resourceContext());
      expect(resolver.snapshot()).toStrictEqual({
        state: 'unavailable',
        reloadError: 'GeoIP database is unavailable',
        reloadErrorSince: NOW,
      });
      now += 60_000;
      revision = 'broken';
      await resolver.reload();
      // Another failure continues the run: the moment it began stays.
      expect(resolver.snapshot()).toStrictEqual({
        state: 'unavailable',
        reloadError: 'corrupt generation',
        reloadErrorSince: NOW,
      });
      now += 60_000;
      revision = 'good';
      await resolver.reload();
      expect(resolver.snapshot()).toStrictEqual({
        state: 'ready',
        revision: 'good',
        loadedAt: NOW + 120_000,
      });
      now += 60_000;
      revision = 'broken';
      await resolver.reload();
      expect(resolver.snapshot()).toStrictEqual({
        state: 'ready',
        revision: 'good',
        loadedAt: NOW + 120_000,
        reloadError: 'corrupt generation',
        reloadErrorSince: NOW + 180_000,
      });
    } finally {
      await resolver.close?.(resourceContext());
    }
  });

  test('a file refused for its age is not reopened or reported again until it changes', async () => {
    let now = NOW;
    let revision = 'old';
    const builtAt: Record<string, number> = {
      old: NOW - 30 * DAY_MS,
      ahead: NOW + DAY_MS,
    };
    const opened: string[] = [];
    const errors: unknown[] = [];
    const resolver = createGeoIpResolver({
      paths: {},
      reload: false,
      clock: () => now,
      onError: (error) => errors.push(error),
      loader: {
        revision: () => revision,
        open: (_paths, expected): GeoIpReader => {
          opened.push(expected);
          return {
            databases: {
              city: {
                path: `/geo/${expected}`,
                type: 'GeoLite2-City',
                builtAt: builtAt[expected] ?? now,
              },
            },
            lookup: () => null,
          };
        },
      },
    });
    try {
      await resolver.start(resourceContext());
      await resolver.reload();
      await resolver.reload();
      expect(opened).toEqual(['old']);
      expect(errors).toHaveLength(1);
      expect(resolver.snapshot().reloadErrorSince).toBe(NOW);

      // A file built "in the future" is retried once its build time has come.
      revision = 'ahead';
      await resolver.reload();
      await resolver.reload();
      expect(opened).toEqual(['old', 'ahead']);
      expect(errors).toHaveLength(2);
      now += 2 * DAY_MS;
      await resolver.reload();
      expect(opened).toEqual(['old', 'ahead', 'ahead']);
      expect(resolver.snapshot()).toMatchObject({ state: 'ready', revision: 'ahead' });
    } finally {
      await resolver.close?.(resourceContext());
    }
  });

  test('a file refused for its type is reopened only when it changes on disk, a failed open every time', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stitchkit-geo-refused-'));
    const city = join(directory, 'city.mmdb');
    await writeFile(city, 'asn file');
    let declared = 'GeoLite2-ASN';
    let failOpen = false;
    const opened: string[] = [];
    const errors: unknown[] = [];
    const resolver = createGeoIpResolver({
      paths: { city },
      reload: false,
      onError: (error) => errors.push(error),
      loader: createMaxMindGeoIpLoader({
        loadPeer: async () => ({
          open: async (path: string) => {
            opened.push(path);
            if (failOpen) throw new Error('EACCES: permission denied');
            return {
              metadata: { databaseType: declared, buildEpoch: new Date() },
              get: () => null,
            };
          },
        }),
      }),
    });
    try {
      await resolver.start(resourceContext());
      await resolver.reload();
      await resolver.reload();
      expect(opened).toHaveLength(1);
      expect(errors).toHaveLength(1);
      expect(resolver.snapshot().reloadError).toContain(
        'is GeoLite2-ASN, not a City database',
      );

      // A new size is a new revision: the replaced file opens.
      declared = 'GeoLite2-City';
      await writeFile(city, 'the city file');
      await resolver.reload();
      expect(opened).toHaveLength(2);
      expect(resolver.snapshot().state).toBe('ready');

      // An open that failed for a reason outside the file is retried on every tick.
      failOpen = true;
      await writeFile(city, 'a third revision');
      await resolver.reload();
      await resolver.reload();
      expect(opened).toHaveLength(4);
      expect(errors).toHaveLength(3);
    } finally {
      await resolver.close?.(resourceContext());
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('an optional resolver reports degraded while it serves nothing or last-known-good, a required one stays healthy', async () => {
    let revision: string | null = null;
    let broken = false;
    const loader = {
      revision: () => revision,
      open: (): GeoIpReader => {
        if (broken) throw new Error('corrupt generation');
        return { lookup: () => null };
      },
    };
    const health: string[] = [];
    const optional = createGeoIpResolver({ paths: {}, loader, reload: false });
    await optional.start(resourceContext(health));
    expect(health).toEqual(['degraded']);
    revision = 'one';
    await optional.reload();
    revision = 'two';
    broken = true;
    await optional.reload();
    expect(health).toEqual(['degraded', 'healthy', 'degraded']);
    await optional.close?.(resourceContext());

    // Seen from the application: a resolver without onError is not silent.
    revision = null;
    const application = createApplication({
      id: 'geo-degraded',
      resources: [createGeoIpResolver({ paths: {}, loader, reload: false })],
    });
    await application.start();
    expect(application.getSnapshot().health).toBe('degraded');
    await application.shutdown();

    // Required: a failed refresh keeps serving and does not close the application's admission.
    revision = 'one';
    broken = false;
    const requiredHealth: string[] = [];
    const required = createGeoIpResolver({
      paths: {},
      loader,
      reload: false,
      required: true,
    });
    await required.start(resourceContext(requiredHealth));
    revision = 'two';
    broken = true;
    await required.reload();
    expect(required.snapshot().reloadError).toBe('corrupt generation');
    expect(requiredHealth).toEqual([]);
    await required.close?.(resourceContext());
  });
});
