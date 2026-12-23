import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import dns from 'node:dns';
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { writeFileAtomic } from '../src/entrypoints/files';
import {
  createGeoIpResolver,
  createMaxMindGeoIpLoader,
  type GeoIpReader,
  type MaxMindGeoIpPaths,
} from '../src/entrypoints/geo';
import { resourceContext } from './session-delivery-fixture';
import { loadOnDemand } from './support/load-on-demand';
import { buildTestMmdb } from './support/mmdb-test-writer';

const DAY_MS = 24 * 60 * 60 * 1000;
const BASE_MS = Date.parse('2026-12-20T12:00:00Z');
const FIXTURES = join(import.meta.dir, 'fixtures/geo');
const GEOLITE_COUNTRY = join(FIXTURES, 'GeoLite2-Country-Test.mmdb');
const GEOLITE_ASN = join(FIXTURES, 'GeoLite2-ASN-Test.mmdb');

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function atomicSymlinkSwap(linkPath: string, targetDir: string): Promise<void> {
  const next = `${linkPath}.next-${Math.random().toString(16).slice(2)}`;
  await symlink(targetDir, next);
  await rename(next, linkPath);
}

function countryMmdb(isoCode: string, name: string, builtAtMs: number): Uint8Array {
  return buildTestMmdb({
    databaseType: 'GeoLite2-Country',
    buildEpochSeconds: Math.floor(builtAtMs / 1000),
    entries: [
      {
        cidr: '93.184.216.0/24',
        record: {
          country: { iso_code: isoCode, names: { en: name } },
          registered_country: { iso_code: isoCode, names: { en: name } },
        },
      },
      {
        cidr: '2001:4860:4860::/48',
        record: {
          country: { iso_code: isoCode, names: { en: name } },
        },
      },
    ],
  });
}

function asnMmdb(asn: number, org: string, builtAtMs: number): Uint8Array {
  return buildTestMmdb({
    databaseType: 'GeoLite2-ASN',
    buildEpochSeconds: Math.floor(builtAtMs / 1000),
    entries: [
      {
        cidr: '93.184.216.0/24',
        record: { autonomous_system_number: asn, autonomous_system_organization: org },
      },
      {
        cidr: '2001:4860:4860::/48',
        record: { autonomous_system_number: asn, autonomous_system_organization: org },
      },
    ],
  });
}

async function openFdCount(): Promise<number | null> {
  if (process.platform !== 'linux') return null;
  try {
    return (await readdir('/proc/self/fd')).length;
  } catch {
    return null;
  }
}

describe('GeoIP Country hot reload, expiration, rollback, and cache isolation', () => {
  test('corrupt, wrong-type, or stale candidate keeps active generation; rollback resets refused; expired generation recovers via atomic replace without stale LRU', async () => {
    const dir = await makeTempDir('stitchkit-geo-reload-');
    const v1Path = join(dir, 'v1.mmdb');
    const badStalePath = join(dir, 'stale.mmdb');
    const activeLink = join(dir, 'GeoLite2-Country.mmdb');
    const gen1BuiltAt = BASE_MS - DAY_MS;

    await writeFile(v1Path, countryMmdb('AM', 'Armenia', gen1BuiltAt));
    await writeFile(badStalePath, countryMmdb('XX', 'Stale', BASE_MS - 12 * DAY_MS));
    await atomicSymlinkSwap(activeLink, v1Path);

    let now = BASE_MS;
    const errors: unknown[] = [];
    const health: string[] = [];
    const resolver = createGeoIpResolver({
      paths: { country: activeLink },
      loader: createMaxMindGeoIpLoader(),
      reload: false,
      clock: () => now,
      onError: (error) => errors.push(error),
    });

    try {
      await resolver.start(resourceContext(health));
      expect(resolver.snapshot().state).toBe('ready');
      expect(resolver.snapshot().databases?.country?.type).toBe('GeoLite2-Country');
      expect(resolver.snapshot().databases?.country?.builtAt).toBe(gen1BuiltAt);

      // Warm maxmind's tiny-lru cache for this exact IP before any swaps.
      for (let i = 0; i < 10; i += 1) {
        expect((await resolver.resolve('93.184.216.34'))?.countryCode).toBe('AM');
      }

      // 1. Corrupt binary and gzipped candidates preserve gen1 and report specific parse refusals.
      const corruptPath = join(dir, 'corrupt.mmdb');
      await writeFile(corruptPath, new Uint8Array([0x01, 0x02, 0x03, 0x04]));
      await atomicSymlinkSwap(activeLink, corruptPath);
      expect(await resolver.reload()).toBe(false);
      expect(resolver.snapshot().state).toBe('ready');
      expect(resolver.snapshot().reloadError).toContain('Cannot parse binary database');
      expect((await resolver.resolve('93.184.216.34'))?.countryCode).toBe('AM');

      const gzipPath = join(dir, 'compressed.mmdb');
      await writeFile(gzipPath, gzipSync(countryMmdb('FR', 'France', now)));
      await atomicSymlinkSwap(activeLink, gzipPath);
      expect(await resolver.reload()).toBe(false);
      expect(resolver.snapshot().state).toBe('ready');
      expect(resolver.snapshot().reloadError).toContain('gzip format');
      expect((await resolver.resolve('93.184.216.34'))?.countryCode).toBe('AM');

      // 2. Wrong-type candidate preserves gen1 and reports type mismatch.
      const wrongTypePath = join(dir, 'wrong-city.mmdb');
      await writeFile(
        wrongTypePath,
        buildTestMmdb({
          databaseType: 'GeoLite2-City',
          buildEpochSeconds: Math.floor(now / 1000),
          entries: [],
        }),
      );
      await atomicSymlinkSwap(activeLink, wrongTypePath);
      expect(await resolver.reload()).toBe(false);
      expect(resolver.snapshot().reloadError).toContain(
        'is GeoLite2-City, not a Country database',
      );
      expect((await resolver.resolve('93.184.216.34'))?.countryCode).toBe('AM');

      // 3. Stale candidate preserves gen1 and enters `refused`.
      await atomicSymlinkSwap(activeLink, badStalePath);
      expect(await resolver.reload()).toBe(false);
      expect(resolver.snapshot().reloadError).toContain('is stale');
      expect((await resolver.resolve('93.184.216.34'))?.countryCode).toBe('AM');

      // 4. Rollback to active gen1 clears reloadError AND resets refused cache;
      //    reintroducing the exact same stale file later must be refused again (not silently healthy).
      await atomicSymlinkSwap(activeLink, v1Path);
      expect(await resolver.reload()).toBe(false);
      expect(resolver.snapshot().reloadError).toBeUndefined();
      expect(health.at(-1)).toBe('healthy');

      await atomicSymlinkSwap(activeLink, badStalePath);
      expect(await resolver.reload()).toBe(false);
      expect(resolver.snapshot().reloadError).toContain('is stale');
      expect(health.at(-1)).toBe('degraded');

      // Roll back to v1 so we can observe active generation aging in place.
      await atomicSymlinkSwap(activeLink, v1Path);
      await resolver.reload();
      expect(resolver.snapshot().reloadError).toBeUndefined();

      // 5. Active version expires in place past 8 days -> degraded last-known-good, still answers AM.
      now += 8 * DAY_MS;
      expect(await resolver.reload()).toBe(false);
      expect(resolver.snapshot().state).toBe('ready');
      expect(resolver.snapshot().reloadError).toContain('is stale');
      expect(resolver.snapshot().reloadErrorSince).toBe(now);
      expect(health.at(-1)).toBe('degraded');
      expect((await resolver.resolve('93.184.216.34'))?.countryCode).toBe('AM');

      // 6. Atomic replacement to fresh gen2 recovers without restart and serves DE (no stale AM cache).
      const gen2BuiltAt = now;
      const v2Path = join(dir, 'v2.mmdb');
      await writeFileAtomic(v2Path, countryMmdb('DE', 'Germany', gen2BuiltAt));
      await atomicSymlinkSwap(activeLink, v2Path);
      expect(await resolver.reload()).toBe(true);
      expect(resolver.snapshot().state).toBe('ready');
      expect(resolver.snapshot().reloadError).toBeUndefined();
      expect(resolver.snapshot().reloadErrorSince).toBeUndefined();
      expect(resolver.snapshot().databases?.country?.builtAt).toBe(gen2BuiltAt);
      expect(health.at(-1)).toBe('healthy');
      expect((await resolver.resolve('93.184.216.34'))?.countryCode).toBe('DE');
      expect((await resolver.resolve('2001:4860:4860::8888'))?.countryCode).toBe('DE');
      expect(errors.length).toBeGreaterThanOrEqual(5);
    } finally {
      await resolver.close();
    }
  });

  test('closing a MaxMind GeoIpReader releases inner readers for GC, is idempotent, propagates close errors, and refuses further lookups', async () => {
    const loader = createMaxMindGeoIpLoader();
    const paths: MaxMindGeoIpPaths = { country: GEOLITE_COUNTRY };
    const revision = await loader.revision(paths);
    if (revision === null) throw new Error('expected revision');
    const realReader = await loader.open(paths, revision);
    expect(realReader.lookup('2.125.160.216')).toBeTruthy();
    await realReader.close?.();
    await realReader.close?.();
    expect(() => realReader.lookup('2.125.160.216')).toThrow('GeoIP reader is closed');

    // Spy peer verifies single close per inner reader, GC release while holding GeoIpReader,
    // and that a synchronous throw in primary.close() still closes asn and propagates.
    const dir = await makeTempDir('stitchkit-geo-close-');
    const cPath = join(dir, 'c.mmdb');
    const aPath = join(dir, 'a.mmdb');
    await Promise.all([writeFile(cPath, 'c'), writeFile(aPath, 'a')]);

    let primaryCloseCalls = 0;
    let asnCloseCalls = 0;
    let primaryRef: WeakRef<object> | undefined;
    let asnRef: WeakRef<object> | undefined;

    const spyLoader = createMaxMindGeoIpLoader({
      loadPeer: async () => ({
        open: async (path: string) => {
          const isCountry = path === cPath;
          const inner = {
            metadata: {
              databaseType: isCountry ? 'GeoLite2-Country' : 'GeoLite2-ASN',
              buildEpoch: new Date(BASE_MS),
            },
            get: () =>
              isCountry
                ? { country: { iso_code: 'AM' } }
                : { autonomous_system_number: 1 },
            close: () => {
              if (isCountry) primaryCloseCalls += 1;
              else asnCloseCalls += 1;
            },
          };
          if (isCountry) primaryRef = new WeakRef(inner);
          else asnRef = new WeakRef(inner);
          return inner;
        },
      }),
    });
    const spyPaths: MaxMindGeoIpPaths = { country: cPath, asn: aPath };
    const spyRev = await spyLoader.revision(spyPaths);
    if (spyRev === null) throw new Error('expected spy revision');
    const retainedClosedReader = await spyLoader.open(spyPaths, spyRev);
    await Promise.all([retainedClosedReader.close?.(), retainedClosedReader.close?.()]);
    await retainedClosedReader.close?.();
    expect([primaryCloseCalls, asnCloseCalls]).toEqual([1, 1]);
    expect(() => retainedClosedReader.lookup('93.184.216.34')).toThrow(
      'GeoIP reader is closed',
    );

    // Inner readers become collectible even while the closed GeoIpReader wrapper stays referenced.
    for (let i = 0; i < 6; i += 1) {
      Bun.gc(true);
      if (primaryRef?.deref() === undefined && asnRef?.deref() === undefined) break;
      await Bun.sleep(5);
    }
    expect(primaryRef?.deref()).toBeUndefined();
    expect(asnRef?.deref()).toBeUndefined();
    void retainedClosedReader;

    // Synchronous throw in primary.close() still runs asn.close() and rejects caller.
    let asnClosedOnError = false;
    const throwingLoader = createMaxMindGeoIpLoader({
      loadPeer: async () => ({
        open: async (path: string) => ({
          metadata: {
            databaseType: path === cPath ? 'GeoLite2-Country' : 'GeoLite2-ASN',
            buildEpoch: new Date(BASE_MS),
          },
          get: () => null,
          close: () => {
            if (path === cPath) throw new Error('primary close boom');
            asnClosedOnError = true;
          },
        }),
      }),
    });
    const errReader = await throwingLoader.open(spyPaths, spyRev);
    await expect(errReader.close?.()).rejects.toThrow('primary close boom');
    expect(asnClosedOnError).toBe(true);
  });

  test('MaxMind loader refuses pre-open and mid-open generation drift on real Country+ASN files', async () => {
    const dir = await makeTempDir('stitchkit-geo-torn-open-');
    const gen1Dir = join(dir, 'gen1');
    const gen2Dir = join(dir, 'gen2');
    await Promise.all([mkdir(gen1Dir), mkdir(gen2Dir)]);
    await Promise.all([
      writeFile(
        join(gen1Dir, 'country.mmdb'),
        countryMmdb('AM', 'Armenia', BASE_MS - DAY_MS),
      ),
      writeFile(join(gen1Dir, 'asn.mmdb'), asnMmdb(1001, 'Net One', BASE_MS - DAY_MS)),
      writeFile(join(gen2Dir, 'country.mmdb'), countryMmdb('DE', 'Germany', BASE_MS)),
      writeFile(join(gen2Dir, 'asn.mmdb'), asnMmdb(2002, 'Net Two', BASE_MS)),
    ]);
    const currentLink = join(dir, 'current');
    await atomicSymlinkSwap(currentLink, gen1Dir);
    const paths = {
      country: join(currentLink, 'country.mmdb'),
      asn: join(currentLink, 'asn.mmdb'),
    } satisfies MaxMindGeoIpPaths;

    // 1. Pre-open revision mismatch (`before !== expectedRevision`).
    const plainLoader = createMaxMindGeoIpLoader();
    const rev1 = await plainLoader.revision(paths);
    if (rev1 === null) throw new Error('expected rev1');
    await atomicSymlinkSwap(currentLink, gen2Dir);
    await expect(plainLoader.open(paths, rev1)).rejects.toThrow(
      'GeoIP database changed before opening a generation',
    );

    // 2. Mid-open symlink flip between opening country and opening asn (`after !== before`).
    await atomicSymlinkSwap(currentLink, gen1Dir);
    const realMaxmind = await loadOnDemand(() => import('maxmind'));
    const closedOnAbort: string[] = [];
    let flipOnce = true;
    const racingLoader = createMaxMindGeoIpLoader({
      loadPeer: async () => ({
        open: async (path: string, opts?: { watchForUpdates?: boolean }) => {
          const inner = await realMaxmind.open(path, opts);
          if (flipOnce && path.endsWith('country.mmdb')) {
            flipOnce = false;
            await atomicSymlinkSwap(currentLink, gen2Dir);
          }
          return {
            metadata: inner.metadata,
            get: (ip: string) => inner.get(ip),
            close: () => {
              closedOnAbort.push(path);
            },
          };
        },
      }),
    });
    const revBeforeFlip = await racingLoader.revision(paths);
    if (revBeforeFlip === null) throw new Error('expected revBeforeFlip');
    await expect(racingLoader.open(paths, revBeforeFlip)).rejects.toThrow(
      'GeoIP database changed while opening a generation',
    );
    expect(closedOnAbort.sort()).toEqual([paths.asn, paths.country].sort());
  });

  test('snapshot never exposes viewer IP addresses even after lookup errors naming an IP', async () => {
    const errors: unknown[] = [];
    const resolver = createGeoIpResolver({
      paths: { country: '/geo/GeoLite2-Country.mmdb' },
      reload: false,
      onError: (error) => errors.push(error),
      loader: {
        revision: () => 'rev-1',
        open: (): GeoIpReader => ({
          databases: {
            country: {
              path: '/geo/GeoLite2-Country.mmdb',
              type: 'GeoLite2-Country',
              builtAt: BASE_MS - DAY_MS,
            },
          },
          lookup: (ip) => {
            if (ip === '93.184.216.34') throw new Error(`lookup failed for ${ip}`);
            return { country: { iso_code: 'DE' } };
          },
        }),
      },
      clock: () => BASE_MS,
    });
    try {
      await resolver.start(resourceContext());
      expect(await resolver.resolve('1.1.1.1')).toStrictEqual({ countryCode: 'DE' });
      expect(await resolver.resolve('93.184.216.34')).toBeNull();
      expect(await resolver.resolve('2001:4860:4860::8888')).toStrictEqual({
        countryCode: 'DE',
      });
      expect(errors).toHaveLength(1);
      const serialized = JSON.stringify(resolver.snapshot());
      expect(serialized).toContain('GeoLite2-Country');
      expect(serialized).not.toContain('1.1.1.1');
      expect(serialized).not.toContain('93.184.216.34');
      expect(serialized).not.toContain('2001:4860:4860::8888');
    } finally {
      await resolver.close();
    }
  });
});

describe('GeoIP Country concurrency, leak safety, and zero per-IP I/O', () => {
  test('parallel lookups during atomic Country+ASN swaps never mix generations or leak readers', async () => {
    const dir = await makeTempDir('stitchkit-geo-concurrent-');
    const gen1Dir = join(dir, 'gen1');
    const gen2Dir = join(dir, 'gen2');
    await Promise.all([mkdir(gen1Dir), mkdir(gen2Dir)]);
    await Promise.all([
      writeFile(
        join(gen1Dir, 'country.mmdb'),
        countryMmdb('AM', 'Armenia', BASE_MS - DAY_MS),
      ),
      writeFile(join(gen1Dir, 'asn.mmdb'), asnMmdb(1001, 'Net One', BASE_MS - DAY_MS)),
      writeFile(join(gen2Dir, 'country.mmdb'), countryMmdb('DE', 'Germany', BASE_MS)),
      writeFile(join(gen2Dir, 'asn.mmdb'), asnMmdb(2002, 'Net Two', BASE_MS)),
    ]);
    const currentLink = join(dir, 'current');
    await atomicSymlinkSwap(currentLink, gen1Dir);

    const realLoader = createMaxMindGeoIpLoader();
    let openedReaders = 0;
    let closedReaders = 0;
    let activeReaders = 0;
    let inFlightLookups = 0;
    let overlapSwaps = 0;
    let closedWhileInFlight = 0;
    let signalWorkersActive: (() => void) | undefined;
    const workersActive = new Promise<void>((resolve) => {
      signalWorkersActive = resolve;
    });

    const trackedLoader = {
      revision: (paths: MaxMindGeoIpPaths) => realLoader.revision(paths),
      async open(
        paths: MaxMindGeoIpPaths,
        expectedRevision: string,
      ): Promise<GeoIpReader> {
        if (inFlightLookups > 0) overlapSwaps += 1;
        const inner = await realLoader.open(paths, expectedRevision);
        openedReaders += 1;
        activeReaders += 1;
        let readerClosed = false;
        let readerInFlight = 0;
        return {
          databases: inner.databases,
          async lookup(ip: string) {
            inFlightLookups += 1;
            readerInFlight += 1;
            signalWorkersActive?.();
            signalWorkersActive = undefined;
            try {
              // Yield across a macrotask so in-flight lookups genuinely overlap reload/retire.
              await new Promise((resolve) => setTimeout(resolve, 1));
              return inner.lookup(ip);
            } finally {
              readerInFlight -= 1;
              inFlightLookups -= 1;
            }
          },
          async close() {
            if (readerClosed) return;
            if (readerInFlight > 0) closedWhileInFlight += 1;
            readerClosed = true;
            activeReaders -= 1;
            closedReaders += 1;
            await inner.close?.();
          },
        };
      },
    };

    const observedPairs = new Set<string>();
    const mixed: string[] = [];
    const errors: unknown[] = [];

    const resolver = createGeoIpResolver({
      paths: {
        country: join(currentLink, 'country.mmdb'),
        asn: join(currentLink, 'asn.mmdb'),
      },
      loader: trackedLoader,
      reload: false,
      clock: () => BASE_MS,
      onError: (error) => errors.push(error),
    });

    try {
      await resolver.start(resourceContext());
      let swapsDone = false;
      let totalLookups = 0;
      const worker = async (): Promise<void> => {
        let i = 0;
        while (!swapsDone || i < 20) {
          const ip = i % 2 === 0 ? '93.184.216.34' : '::ffff:93.184.216.34';
          const result = await resolver.resolve(ip);
          totalLookups += 1;
          const pair = `${result?.countryCode ?? 'null'}:${result?.autonomousSystemNumber ?? 'null'}`;
          observedPairs.add(pair);
          if (pair !== 'AM:1001' && pair !== 'DE:2002') {
            mixed.push(pair);
          }
          i += 1;
        }
      };

      const swaps = (async () => {
        await workersActive;
        for (let step = 0; step < 6; step += 1) {
          await atomicSymlinkSwap(currentLink, step % 2 === 0 ? gen2Dir : gen1Dir);
          const swapped = await resolver.reload();
          expect(swapped).toBe(true);
          await new Promise((resolve) => setTimeout(resolve, 2));
        }
        swapsDone = true;
      })();

      await Promise.all([swaps, ...Array.from({ length: 12 }, () => worker())]);
      expect(totalLookups).toBeGreaterThanOrEqual(240);
      expect(overlapSwaps).toBeGreaterThan(0);
      expect(closedWhileInFlight).toBe(0);
      expect(mixed).toEqual([]);
      expect(observedPairs.has('AM:1001')).toBe(true);
      expect(observedPairs.has('DE:2002')).toBe(true);
      expect(activeReaders).toBe(1);
      expect(errors).toEqual([]);
    } finally {
      await resolver.close();
    }

    expect(openedReaders).toBe(7);
    expect(closedReaders).toBe(openedReaders);
    expect(activeReaders).toBe(0);
  });

  test('resolving IPs performs no per-IP file open or network call', async () => {
    const dir = await makeTempDir('stitchkit-geo-no-io-');
    const countryPath = join(dir, 'GeoLite2-Country.mmdb');
    const asnPath = join(dir, 'GeoLite2-ASN.mmdb');
    await Promise.all([
      copyFile(GEOLITE_COUNTRY, countryPath),
      copyFile(GEOLITE_ASN, asnPath),
    ]);

    const fetchSpy = spyOn(globalThis, 'fetch');
    const socketConnectSpy = spyOn(net.Socket.prototype, 'connect');
    const dnsLookupSpy = spyOn(dns, 'lookup');

    const resolver = createGeoIpResolver({
      paths: { country: countryPath, asn: asnPath },
      loader: createMaxMindGeoIpLoader(),
      reload: false,
      freshness: false,
    });

    try {
      await resolver.start(resourceContext());
      expect(resolver.snapshot().state).toBe('ready');

      // Delete both MMDB files on disk: if resolve() opened files per IP, lookups would fail.
      await Promise.all([rm(countryPath), rm(asnPath)]);
      const fdBefore = await openFdCount();

      const sample = [
        '2.125.160.216',
        '216.160.83.56',
        '2001:218::1',
        '::ffff:2.125.160.216',
        '8.8.8.8',
        '127.0.0.1',
      ];
      let hits = 0;
      for (let i = 0; i < 1_000; i += 1) {
        const ip = sample[i % sample.length] ?? '8.8.8.8';
        const attr = await resolver.resolve(ip);
        if (ip === '2.125.160.216' || ip === '::ffff:2.125.160.216') {
          expect(attr?.countryCode).toBe('GB');
          hits += 1;
        } else if (ip === '216.160.83.56') {
          expect(attr?.countryCode).toBe('US');
          expect(attr?.autonomousSystemNumber).toBe(209);
          hits += 1;
        } else if (ip === '2001:218::1') {
          expect(attr?.countryCode).toBe('JP');
          hits += 1;
        } else {
          expect(attr).toBeNull();
        }
      }
      expect(hits).toBeGreaterThan(600);

      const fdAfter = await openFdCount();
      if (fdBefore !== null && fdAfter !== null) {
        expect(fdAfter).toBeLessThanOrEqual(fdBefore + 2);
      }
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(socketConnectSpy).not.toHaveBeenCalled();
      expect(dnsLookupSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
      socketConnectSpy.mockRestore();
      dnsLookupSpy.mockRestore();
      await resolver.close();
    }
  });
});
