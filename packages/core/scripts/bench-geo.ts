/**
 * Reproducible GeoIP lookup benchmark comparing Country and City (with and without ASN)
 * over real `maxmind` readers for both repeated hot IPs and >10,000 unique populated IPs.
 *
 * Each workload runs on its own freshly opened resolver so the cold `unique` pass does
 * not pre-populate `maxmind`'s 10,000-entry `tiny-lru` cache before timing.
 *
 * Usage:
 *   bun run --cwd packages/core bench:geo
 *   bun run --cwd packages/core bench:geo --country /path/Country.mmdb --city /path/City.mmdb [--asn /path/ASN.mmdb]
 */
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createGeoIpResolver,
  createMaxMindGeoIpLoader,
  type MaxMindGeoIpPaths,
} from '../src/entrypoints/geo';
import { resourceContext } from '../tests/session-delivery-fixture';
import { buildTestMmdb, type MmdbEntry } from '../tests/support/mmdb-test-writer';

const FIXTURES = join(import.meta.dir, '../tests/fixtures/geo');
const JIT_WARMUP_LOOKUPS = 4_000;
const REPEATED_WARMUP_LOOKUPS = 2_000;
const REPEATED_LOOKUPS = 20_000;
const UNIQUE_OFFSETS = 12_000;

interface WorkloadMetrics {
  readonly dataset: string;
  readonly mode: 'country' | 'country+asn' | 'city' | 'city+asn';
  readonly workload: 'repeated' | 'unique';
  readonly lookups: number;
  readonly uniqueIps: number;
  readonly hits: number;
  readonly asnHits: number;
  readonly misses: number;
  readonly elapsedMs: number;
  readonly opsPerSec: number;
  readonly p50Us: number;
  readonly p95Us: number;
  readonly p99Us: number;
  readonly dbSizesBytes: Readonly<Record<string, number>>;
  readonly rssMb: number;
  readonly heapUsedMb: number;
  readonly workloadHeapDeltaMb: number;
  readonly externalMb: number;
  readonly arrayBuffersMb: number;
  readonly loadRssDeltaMb: number;
  readonly loadArrayBuffersDeltaMb: number;
}

function mb(bytes: number): number {
  return Math.round((bytes / (1024 * 1024)) * 100) / 100;
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function percentile(sortedNs: readonly number[], fraction: number): number {
  if (sortedNs.length === 0) return 0;
  const index = Math.min(sortedNs.length - 1, Math.floor(sortedNs.length * fraction));
  return round((sortedNs[index] ?? 0) / 1_000);
}

function parseCliArgs(argv: readonly string[]): {
  readonly country?: string;
  readonly city?: string;
  readonly asn?: string;
} {
  let country: string | undefined;
  let city: string | undefined;
  let asn: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = argv[i + 1];
    if (flag === '--country' && next) {
      country = next;
      i += 1;
    } else if (flag === '--city' && next) {
      city = next;
      i += 1;
    } else if (flag === '--asn' && next) {
      asn = next;
      i += 1;
    }
  }
  if ((country !== undefined) !== (city !== undefined)) {
    throw new Error(
      'Pass both --country <path> and --city <path> together (with optional --asn)',
    );
  }
  return {
    ...(country ? { country } : {}),
    ...(city ? { city } : {}),
    ...(asn ? { asn } : {}),
  };
}

/** Public `/8` first octets outside IANA reserved/private blocks for diverse custom-DB sweeps. */
const DIVERSE_PUBLIC_OCTETS = [
  1, 2, 8, 9, 13, 18, 23, 31, 37, 45, 46, 51, 52, 62, 67, 77, 78, 80, 81, 82, 85, 88, 91,
  93, 95, 103, 104, 109, 118, 128, 138, 142, 146, 151, 162, 176, 178, 185, 193, 194, 195,
  208, 212, 213, 216, 217,
];

function generateDiversePublicIps(count: number): string[] {
  const ips = new Array<string>(count);
  for (let i = 0; i < count; i += 1) {
    const o1 = DIVERSE_PUBLIC_OCTETS[i % DIVERSE_PUBLIC_OCTETS.length] ?? 93;
    const step = Math.floor(i / DIVERSE_PUBLIC_OCTETS.length);
    const o2 = (step * 17) & 0xff;
    const o3 = ((step >>> 4) * 29 + (i & 0x7f)) & 0xff;
    const o4 = ((i * 13) % 253) + 1;
    ips[i] = `${o1}.${o2}.${o3}.${o4}`;
  }
  return ips;
}

function generateSyntheticEntries(count: number): {
  readonly countryEntries: MmdbEntry[];
  readonly cityEntries: MmdbEntry[];
  readonly asnEntries: MmdbEntry[];
  readonly ips: string[];
} {
  const countryEntries: MmdbEntry[] = [];
  const cityEntries: MmdbEntry[] = [];
  const asnEntries: MmdbEntry[] = [];
  const ips: string[] = [];
  const codes = ['AM', 'DE', 'GB', 'JP', 'US', 'FR', 'NL', 'SG'];

  for (let i = 0; i < count; i += 1) {
    // Public `11.x.y.1/32` addresses with distinct inline data-section offsets (>10k tiny-lru).
    const o1 = 11 + Math.floor(i / 65_536);
    const o2 = (i >>> 8) & 0xff;
    const o3 = i & 0xff;
    const ip = `${o1}.${o2}.${o3}.1`;
    const cidr = `${ip}/32`;
    const code = codes[i % codes.length] ?? 'US';
    ips.push(ip);
    const baseRecord = {
      continent: {
        code: 'EU',
        geoname_id: 6255148,
        names: { en: 'Europe', de: 'Europa', fr: 'Europe', cs: 'Evropa' },
      },
      country: {
        iso_code: code,
        geoname_id: 2_000_000 + i,
        names: { en: `Country-${i}`, de: `Land-${i}`, fr: `Pays-${i}`, cs: `Země-${i}` },
      },
      registered_country: {
        iso_code: code,
        geoname_id: 2_000_000 + i,
        names: { en: `Country-${i}` },
      },
    };
    countryEntries.push({ cidr, record: baseRecord });
    cityEntries.push({
      cidr,
      record: {
        ...baseRecord,
        subdivisions: [
          { iso_code: '01', geoname_id: 3_000_000 + i, names: { en: `Region-${i}` } },
        ],
        city: {
          geoname_id: 4_000_000 + i,
          names: {
            en: `City-${i}`,
            de: `Stadt-${i}`,
            fr: `Ville-${i}`,
            cs: `Město-${i}`,
          },
        },
        postal: { code: String(10_000 + (i % 89_999)) },
        location: {
          latitude: 40 + (i % 1_000) * 0.01,
          longitude: 44 + (i % 1_000) * 0.01,
          time_zone: 'Asia/Yerevan',
          accuracy_radius: 20,
        },
      },
    });
    asnEntries.push({
      cidr,
      record: {
        autonomous_system_number: 64_512 + i,
        autonomous_system_organization: `Network-${i}`,
      },
    });
  }
  return { countryEntries, cityEntries, asnEntries, ips };
}

async function dbSizes(paths: MaxMindGeoIpPaths): Promise<Record<string, number>> {
  const sizes: Record<string, number> = {};
  if (paths.city) sizes.city = (await stat(paths.city)).size;
  if (paths.country) sizes.country = (await stat(paths.country)).size;
  if (paths.asn) sizes.asn = (await stat(paths.asn)).size;
  return sizes;
}

async function measureWorkload(options: {
  readonly dataset: string;
  readonly mode: WorkloadMetrics['mode'];
  readonly workload: 'repeated' | 'unique';
  readonly paths: MaxMindGeoIpPaths;
  readonly ips: readonly string[];
  readonly lookups: number;
  readonly warmupLookups: number;
}): Promise<WorkloadMetrics> {
  Bun.gc(true);
  const beforeLoad = process.memoryUsage();
  const sizes = await dbSizes(options.paths);
  const resolver = createGeoIpResolver({
    paths: options.paths,
    loader: createMaxMindGeoIpLoader(),
    reload: false,
    freshness: false,
  });
  try {
    await resolver.start(resourceContext());
    if (resolver.snapshot().state !== 'ready') {
      throw new Error(
        `Benchmark resolver failed to load: ${resolver.snapshot().reloadError}`,
      );
    }
    Bun.gc(true);
    const afterLoad = process.memoryUsage();
    const loadRssDeltaMb = mb(afterLoad.rss - beforeLoad.rss);
    const loadArrayBuffersDeltaMb = mb(afterLoad.arrayBuffers - beforeLoad.arrayBuffers);

    // Only `repeated` warms the resolver's LRU cache; `unique` starts cold on a fresh reader.
    for (let i = 0; i < options.warmupLookups; i += 1) {
      await resolver.resolve(options.ips[i % options.ips.length] ?? '8.8.8.8');
    }

    const samples = new Array<number>(options.lookups);
    let hits = 0;
    let asnHits = 0;
    let misses = 0;
    const started = Bun.nanoseconds();
    for (let i = 0; i < options.lookups; i += 1) {
      const ip = options.ips[i % options.ips.length] ?? '8.8.8.8';
      const t0 = Bun.nanoseconds();
      const result = await resolver.resolve(ip);
      samples[i] = Bun.nanoseconds() - t0;
      if (result !== null) {
        hits += 1;
        if (result.autonomousSystemNumber !== undefined) asnHits += 1;
      } else {
        misses += 1;
      }
    }
    const elapsedNs = Bun.nanoseconds() - started;
    const elapsedMs = round(elapsedNs / 1_000_000);
    samples.sort((a, b) => a - b);
    Bun.gc(true);
    const mem = process.memoryUsage();
    return {
      dataset: options.dataset,
      mode: options.mode,
      workload: options.workload,
      lookups: options.lookups,
      uniqueIps: options.ips.length,
      hits,
      asnHits,
      misses,
      elapsedMs,
      opsPerSec: Math.round((options.lookups * 1_000_000_000) / elapsedNs),
      p50Us: percentile(samples, 0.5),
      p95Us: percentile(samples, 0.95),
      p99Us: percentile(samples, 0.99),
      dbSizesBytes: sizes,
      rssMb: mb(mem.rss),
      heapUsedMb: mb(mem.heapUsed),
      workloadHeapDeltaMb: mb(mem.heapUsed - afterLoad.heapUsed),
      externalMb: mb(mem.external),
      arrayBuffersMb: mb(mem.arrayBuffers),
      loadRssDeltaMb,
      loadArrayBuffersDeltaMb,
    };
  } finally {
    await resolver.close();
  }
}

async function runDataset(options: {
  readonly dataset: string;
  readonly countryPath: string;
  readonly cityPath: string;
  readonly asnPath?: string;
  readonly repeatedPool: readonly string[];
  readonly uniquePool: readonly string[];
}): Promise<WorkloadMetrics[]> {
  const modes: {
    readonly mode: WorkloadMetrics['mode'];
    readonly paths: MaxMindGeoIpPaths;
  }[] = [
    { mode: 'country', paths: { country: options.countryPath } },
    ...(options.asnPath
      ? [
          {
            mode: 'country+asn' as const,
            paths: { country: options.countryPath, asn: options.asnPath },
          },
        ]
      : []),
    { mode: 'city', paths: { city: options.cityPath } },
    ...(options.asnPath
      ? [
          {
            mode: 'city+asn' as const,
            paths: { city: options.cityPath, asn: options.asnPath },
          },
        ]
      : []),
  ];

  const results: WorkloadMetrics[] = [];
  for (const { mode, paths } of modes) {
    results.push(
      await measureWorkload({
        dataset: options.dataset,
        mode,
        workload: 'repeated',
        paths,
        ips: options.repeatedPool,
        lookups: REPEATED_LOOKUPS,
        warmupLookups: REPEATED_WARMUP_LOOKUPS,
      }),
      await measureWorkload({
        dataset: options.dataset,
        mode,
        workload: 'unique',
        paths,
        ips: options.uniquePool,
        lookups: options.uniquePool.length,
        warmupLookups: 0,
      }),
    );
  }
  return results;
}

const cli = parseCliArgs(process.argv.slice(2));
const allResults: WorkloadMetrics[] = [];

// Pre-warm JIT across resolver, IP normalization, and Zod record mapping on a throwaway reader.
{
  const warmResolver = createGeoIpResolver({
    paths: {
      country: cli.country ?? join(FIXTURES, 'GeoLite2-Country-Test.mmdb'),
      ...(cli.asn
        ? { asn: cli.asn }
        : cli.country
          ? {}
          : { asn: join(FIXTURES, 'GeoLite2-ASN-Test.mmdb') }),
    },
    loader: createMaxMindGeoIpLoader(),
    reload: false,
    freshness: false,
  });
  await warmResolver.start(resourceContext());
  for (let i = 0; i < JIT_WARMUP_LOOKUPS; i += 1) {
    await warmResolver.resolve(i % 2 === 0 ? '2.125.160.216' : '2001:218::1');
  }
  await warmResolver.close();
}

if (cli.country && cli.city) {
  const repeatedPool = [
    '8.8.8.8',
    '1.1.1.1',
    '93.184.216.34',
    '::ffff:8.8.8.8',
    '2001:4860:4860::8888',
  ];
  allResults.push(
    ...(await runDataset({
      dataset: 'cli-custom',
      countryPath: cli.country,
      cityPath: cli.city,
      ...(cli.asn ? { asnPath: cli.asn } : {}),
      repeatedPool,
      uniquePool: generateDiversePublicIps(UNIQUE_OFFSETS),
    })),
  );
} else {
  // Dataset 1: official MaxMind test fixtures (small subnets; exercises real vendor binary records).
  const officialRepeated = [
    '216.160.83.56',
    '67.43.156.1',
    '2.125.160.216',
    '81.2.69.160',
    '2001:218::1',
    '2a02:d980::1',
    '::ffff:216.160.83.56',
    '::ffff:67.43.156.1',
  ];
  const officialUnique = Array.from({ length: UNIQUE_OFFSETS }, (_, i) =>
    i % 2 === 0
      ? `2001:218::${(i + 1).toString(16)}`
      : `2600:6000::${(i + 1).toString(16)}`,
  );
  allResults.push(
    ...(await runDataset({
      dataset: 'official-fixtures',
      countryPath: join(FIXTURES, 'GeoLite2-Country-Test.mmdb'),
      cityPath: join(FIXTURES, 'GeoIP2-City-Test.mmdb'),
      asnPath: join(FIXTURES, 'GeoLite2-ASN-Test.mmdb'),
      repeatedPool: officialRepeated,
      uniquePool: officialUnique,
    })),
  );

  // Dataset 2: 12,000 distinct data-section offsets (> maxmind's 10,000-entry tiny-lru cache, cold start).
  const synthDir = await mkdtemp(join(tmpdir(), 'stitchkit-bench-geo-'));
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    const { countryEntries, cityEntries, asnEntries, ips } =
      generateSyntheticEntries(UNIQUE_OFFSETS);
    const countryPath = join(synthDir, 'country-12k.mmdb');
    const cityPath = join(synthDir, 'city-12k.mmdb');
    const asnPath = join(synthDir, 'asn-12k.mmdb');
    await Promise.all([
      writeFile(
        countryPath,
        buildTestMmdb({
          databaseType: 'GeoLite2-Country',
          buildEpochSeconds: nowSec,
          ipVersion: 4,
          entries: countryEntries,
        }),
      ),
      writeFile(
        cityPath,
        buildTestMmdb({
          databaseType: 'GeoLite2-City',
          buildEpochSeconds: nowSec,
          ipVersion: 4,
          entries: cityEntries,
        }),
      ),
      writeFile(
        asnPath,
        buildTestMmdb({
          databaseType: 'GeoLite2-ASN',
          buildEpochSeconds: nowSec,
          ipVersion: 4,
          entries: asnEntries,
        }),
      ),
    ]);
    allResults.push(
      ...(await runDataset({
        dataset: 'synthetic-12k-offsets',
        countryPath,
        cityPath,
        asnPath,
        repeatedPool: ips.slice(0, 16),
        uniquePool: ips,
      })),
    );
  } finally {
    await rm(synthDir, { recursive: true, force: true });
  }
}

console.log(
  JSON.stringify(
    {
      runtime: `bun ${Bun.version}`,
      platform: `${process.platform}/${process.arch}`,
      note: 'rssMb is cumulative process RSS; compare loadArrayBuffersDeltaMb and workloadHeapDeltaMb per mode',
      jitWarmupLookups: JIT_WARMUP_LOOKUPS,
      repeatedWarmupLookups: REPEATED_WARMUP_LOOKUPS,
      repeatedLookups: REPEATED_LOOKUPS,
      uniqueOffsets: UNIQUE_OFFSETS,
      results: allResults,
    },
    null,
    2,
  ),
);
