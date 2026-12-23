import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeFileAtomic } from '../src/entrypoints/files';
import {
  createGeoIpResolver,
  createMaxMindGeoIpLoader,
  type MaxMindGeoIpPaths,
} from '../src/entrypoints/geo';
import { resourceContext } from './session-delivery-fixture';
import { buildTestMmdb } from './support/mmdb-test-writer';
import { instanceOf } from './support/narrow';

const DAY_MS = 24 * 60 * 60 * 1000;
const FIXTURES = join(import.meta.dir, 'fixtures/geo');
const GEOLITE_COUNTRY = join(FIXTURES, 'GeoLite2-Country-Test.mmdb');
const GEOIP2_COUNTRY = join(FIXTURES, 'GeoIP2-Country-Test.mmdb');
const GEOIP2_CITY = join(FIXTURES, 'GeoIP2-City-Test.mmdb');
const GEOLITE_ASN = join(FIXTURES, 'GeoLite2-ASN-Test.mmdb');

/** Compile-time check for the mutually exclusive `MaxMindGeoIpPaths` union. */
function verifyMaxMindPathTypes(): void {
  const cityOnly: MaxMindGeoIpPaths = { city: '/geo/city.mmdb' };
  const cityWithAsn: MaxMindGeoIpPaths = { city: '/geo/city.mmdb', asn: '/geo/asn.mmdb' };
  const countryOnly: MaxMindGeoIpPaths = { country: '/geo/country.mmdb' };
  const countryWithAsn: MaxMindGeoIpPaths = {
    country: '/geo/country.mmdb',
    asn: '/geo/asn.mmdb',
  };
  // @ts-expect-error neither city nor country is provided
  const missingSource: MaxMindGeoIpPaths = {};
  // @ts-expect-error ASN alone is not a geographic source
  const asnOnly: MaxMindGeoIpPaths = { asn: '/geo/asn.mmdb' };
  // @ts-expect-error city and country cannot both be provided
  const bothSources: MaxMindGeoIpPaths = {
    city: '/geo/city.mmdb',
    country: '/geo/country.mmdb',
  };
  // @ts-expect-error city and country cannot both be provided even with asn
  const bothWithAsn: MaxMindGeoIpPaths = {
    city: '/geo/city.mmdb',
    country: '/geo/country.mmdb',
    asn: '/geo/asn.mmdb',
  };
  void [
    cityOnly,
    cityWithAsn,
    countryOnly,
    countryWithAsn,
    missingSource,
    asnOnly,
    bothSources,
    bothWithAsn,
  ];
}
void verifyMaxMindPathTypes;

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

describe('MaxMind Country path contract and runtime validation', () => {
  test('runtime rejects missing source, both city and country, and blank or non-string paths', async () => {
    const loader = createMaxMindGeoIpLoader();
    const cases: readonly [unknown, string][] = [
      [null, 'must be an object specifying either city or country'],
      [{}, 'must specify either city or country'],
      [{ asn: GEOLITE_ASN }, 'must specify either city or country'],
      [
        { city: GEOIP2_CITY, country: GEOLITE_COUNTRY },
        'either city or country, not both',
      ],
      [{ city: '', country: GEOLITE_COUNTRY }, 'either city or country, not both'],
      [{ city: '' }, 'city database path must be a non-empty string'],
      [{ country: '   ' }, 'country database path must be a non-empty string'],
      [
        { country: GEOLITE_COUNTRY, asn: '' },
        'asn database path must be a non-empty string',
      ],
      [{ country: 42 }, 'country database path must be a non-empty string'],
    ];

    const expectTypeError = async (
      fn: () => unknown,
      expected: string,
    ): Promise<void> => {
      try {
        await fn();
        throw new Error(`expected rejection with TypeError (${expected})`);
      } catch (error) {
        expect(error).toBeInstanceOf(TypeError);
        expect(instanceOf(error, TypeError).message).toContain(expected);
      }
    };

    for (const [invalid, expected] of cases) {
      // @ts-expect-error not what the type asks for: the test hands over exactly this
      const unsafePaths: MaxMindGeoIpPaths = invalid;
      await expectTypeError(() => loader.revision(unsafePaths), expected);
      await expectTypeError(() => loader.open(unsafePaths, 'any'), expected);

      const optional = createGeoIpResolver({
        paths: unsafePaths,
        loader,
        reload: false,
        freshness: false,
      });
      await optional.start(resourceContext());
      expect(optional.snapshot().state).toBe('unavailable');
      expect(optional.snapshot().reloadError).toContain(expected);
      await optional.close();

      const required = createGeoIpResolver({
        paths: unsafePaths,
        loader,
        reload: false,
        freshness: false,
        required: true,
      });
      try {
        await required.start(resourceContext());
        throw new Error(`expected required.start to reject (${expected})`);
      } catch (error) {
        expect(error).toBeInstanceOf(Error);
        expect(instanceOf(error, Error).message).toContain(expected);
        expect(instanceOf(error, Error).cause).toBeInstanceOf(TypeError);
      }
      await required.close();
    }

    // Explicit `undefined` for the unused sibling key is valid under standard TypeScript settings.
    const explicitUndefined: MaxMindGeoIpPaths = {
      country: GEOLITE_COUNTRY,
      city: undefined,
      asn: undefined,
    };
    const rev = await loader.revision(explicitUndefined);
    expect(rev).toStartWith('country:');
  });

  test('MaxMindGeoIpPaths city, country, and asn options each load their declared database', async () => {
    const loader = createMaxMindGeoIpLoader();
    const cityResolver = createGeoIpResolver({
      paths: { city: GEOIP2_CITY, asn: GEOLITE_ASN },
      loader,
      reload: false,
      freshness: false,
    });
    const countryResolver = createGeoIpResolver({
      paths: { country: GEOLITE_COUNTRY, asn: GEOLITE_ASN },
      loader,
      reload: false,
      freshness: false,
    });
    try {
      await cityResolver.start(resourceContext());
      await countryResolver.start(resourceContext());
      expect(cityResolver.snapshot().databases?.city?.type).toBe('GeoIP2-City');
      expect(cityResolver.snapshot().databases?.asn?.type).toBe('GeoLite2-ASN');
      expect(countryResolver.snapshot().databases?.country?.type).toBe(
        'GeoLite2-Country',
      );
      expect(countryResolver.snapshot().databases?.asn?.type).toBe('GeoLite2-ASN');
      const fromCity = await cityResolver.resolve('216.160.83.56');
      const fromCountry = await countryResolver.resolve('216.160.83.56');
      expect(fromCity?.city).toBe('Milton');
      expect(fromCity?.autonomousSystemNumber).toBe(209);
      expect(fromCountry?.countryCode).toBe('US');
      expect(fromCountry?.registeredCountryCode).toBe('GB');
      expect(fromCountry?.autonomousSystemNumber).toBe(209);
      expect(Object.hasOwn(fromCountry ?? {}, 'city')).toBe(false);
    } finally {
      await cityResolver.close();
      await countryResolver.close();
    }
  });
});

describe('Real MaxMind adapter with official Country, City, and ASN test MMDBs', () => {
  test('GeoLite2-Country and GeoIP2-Country resolve IPv4, IPv6, mapped IPv4, unknown, and private IPs without fabricating city or coordinates', async () => {
    const geolite = createGeoIpResolver({
      paths: { country: GEOLITE_COUNTRY },
      loader: createMaxMindGeoIpLoader(),
      reload: false,
      freshness: false,
    });
    const geoip2 = createGeoIpResolver({
      paths: { country: GEOIP2_COUNTRY, asn: GEOLITE_ASN },
      loader: createMaxMindGeoIpLoader(),
      reload: false,
      freshness: false,
    });
    const errors: unknown[] = [];
    const health: string[] = [];
    const geoliteWithHealth = createGeoIpResolver({
      paths: { country: GEOLITE_COUNTRY },
      loader: createMaxMindGeoIpLoader(),
      reload: false,
      freshness: false,
      onError: (error) => errors.push(error),
    });

    try {
      await geolite.start(resourceContext());
      await geoip2.start(resourceContext());
      await geoliteWithHealth.start(resourceContext(health));

      expect(geolite.snapshot().state).toBe('ready');
      expect(geolite.snapshot().databases?.country?.type).toBe('GeoLite2-Country');
      expect(geoip2.snapshot().state).toBe('ready');
      expect(geoip2.snapshot().databases?.country?.type).toBe('GeoIP2-Country');
      expect(geoip2.snapshot().databases?.asn?.type).toBe('GeoLite2-ASN');

      // IPv4 with distinct located country (GB) and registered country (FR).
      const gbFr = await geolite.resolve('2.125.160.216');
      expect(gbFr).toMatchObject({
        continentCode: 'EU',
        countryCode: 'GB',
        countryName: 'United Kingdom',
        registeredCountryCode: 'FR',
        registeredCountryName: 'France',
      });
      for (const absent of [
        'city',
        'cityGeonameId',
        'regionCode',
        'regionName',
        'postalCode',
        'latitude',
        'longitude',
        'timezone',
        'accuracyRadiusKm',
        'autonomousSystemNumber',
      ]) {
        expect(Object.hasOwn(gbFr ?? {}, absent)).toBe(false);
      }

      // IPv6 (lowercase and uppercase hex).
      expect(await geolite.resolve('2001:218::1')).toMatchObject({
        countryCode: 'JP',
        registeredCountryCode: 'JP',
      });
      expect(await geolite.resolve('2A02:D980::1')).toMatchObject({
        countryCode: 'TR',
        registeredCountryCode: 'TR',
      });

      // IPv4-mapped IPv6 forms (dotted, uppercase, hex, uncompressed, trimmed) resolve identically.
      for (const mapped of [
        '::ffff:2.125.160.216',
        '::FFFF:2.125.160.216',
        '::ffff:027d:a0d8',
        '0:0:0:0:0:ffff:2.125.160.216',
        '  ::ffff:2.125.160.216  ',
      ]) {
        expect(await geolite.resolve(mapped)).toStrictEqual(gbFr);
      }

      // GeoIP2-Country + ASN hits a network absent from GeoLite2-Country and merges ASN.
      expect(await geolite.resolve('214.78.120.1')).toBeNull();
      const geoip2Us = await geoip2.resolve('214.78.120.1');
      expect(geoip2Us).toMatchObject({
        countryCode: 'US',
        registeredCountryCode: 'US',
        autonomousSystemNumber: 721,
      });
      expect(Object.hasOwn(geoip2Us ?? {}, 'city')).toBe(false);
      expect(Object.hasOwn(geoip2Us ?? {}, 'latitude')).toBe(false);

      // Private, loopback, link-local, mapped-private, zone-scoped, and invalid IPs return null.
      for (const nonPublic of [
        '127.0.0.1',
        '10.0.0.1',
        '192.168.1.1',
        '100.64.0.1',
        '::1',
        'fc00::1',
        'fe80::1',
        '::ffff:127.0.0.1',
        '::ffff:10.0.0.1',
        '2001:218::1%eth0',
        'not-an-ip',
        '',
      ]) {
        expect(await geolite.resolve(nonPublic)).toBeNull();
      }

      // Unknown public IP: null while ready, healthy, no reloadError, no onError.
      expect(geoliteWithHealth.snapshot().state).toBe('ready');
      expect(await geoliteWithHealth.resolve('8.8.8.8')).toBeNull();
      expect(geoliteWithHealth.snapshot().state).toBe('ready');
      expect(geoliteWithHealth.snapshot().reloadError).toBeUndefined();
      expect(errors).toEqual([]);
      expect(health).toEqual(['healthy']);
    } finally {
      await geolite.close();
      await geoip2.close();
      await geoliteWithHealth.close();
    }
  });

  test('IPv4-only Country and ASN MMDBs resolve mapped IPv4 via normalization, refuse IPv6 prefix collisions, and keep registered-only records separate from countryCode', async () => {
    const dir = await makeTempDir('stitchkit-geo-v4-');
    const dbPath = join(dir, 'GeoLite2-Country-v4.mmdb');
    const asnPath = join(dir, 'GeoLite2-ASN-v4.mmdb');
    const nowSec = Math.floor(Date.parse('2026-12-20T12:00:00Z') / 1000);
    await writeFile(
      dbPath,
      buildTestMmdb({
        databaseType: 'GeoLite2-Country',
        buildEpochSeconds: nowSec - 3600,
        ipVersion: 4,
        entries: [
          {
            cidr: '32.1.2.0/24',
            record: {
              country: {
                iso_code: 'US',
                geoname_id: 6252001,
                names: { en: 'United States' },
              },
            },
          },
          {
            cidr: '93.184.216.0/24',
            record: {
              country: { iso_code: 'AM', geoname_id: 174982, names: { en: 'Armenia' } },
              registered_country: {
                iso_code: 'DE',
                geoname_id: 2921044,
                names: { en: 'Germany' },
              },
            },
          },
          {
            cidr: '93.184.217.0/24',
            record: {
              registered_country: {
                iso_code: 'DE',
                geoname_id: 2921044,
                names: { en: 'Germany' },
              },
            },
          },
        ],
      }),
    );
    await writeFile(
      asnPath,
      buildTestMmdb({
        databaseType: 'GeoLite2-ASN',
        buildEpochSeconds: nowSec - 3600,
        ipVersion: 4,
        entries: [
          {
            cidr: '32.1.2.0/24',
            record: {
              autonomous_system_number: 64512,
              autonomous_system_organization: 'Prefix Collision Guard Net',
            },
          },
        ],
      }),
    );

    const resolver = createGeoIpResolver({
      paths: { country: dbPath, asn: asnPath },
      loader: createMaxMindGeoIpLoader(),
      reload: false,
      clock: () => nowSec * 1000,
    });
    const dualCountryWithIpv4Asn = createGeoIpResolver({
      paths: { country: GEOLITE_COUNTRY, asn: asnPath },
      loader: createMaxMindGeoIpLoader(),
      reload: false,
      freshness: false,
    });
    try {
      await resolver.start(resourceContext());
      await dualCountryWithIpv4Asn.start(resourceContext());
      expect(resolver.snapshot().state).toBe('ready');

      const expected = {
        countryCode: 'AM',
        countryName: 'Armenia',
        countryGeonameId: 174982,
        registeredCountryCode: 'DE',
        registeredCountryName: 'Germany',
        registeredCountryGeonameId: 2921044,
        localizedNames: {
          country: { en: 'Armenia' },
          registeredCountry: { en: 'Germany' },
        },
      };
      expect(await resolver.resolve('93.184.216.34')).toStrictEqual(expected);
      expect(await resolver.resolve('::ffff:93.184.216.34')).toStrictEqual(expected);
      expect(await resolver.resolve('::ffff:5db8:d822')).toStrictEqual(expected);

      // Positive control: 32.1.2.24 matches the IPv4-only Country and ASN trees.
      expect(await resolver.resolve('32.1.2.24')).toMatchObject({
        countryCode: 'US',
        autonomousSystemNumber: 64512,
      });
      // Negative control: 2001:218::1 starts with bytes 0x20.0x01.0x02.0x18 (32.1.2.24);
      // IPv4-only readers must not walk their 32-bit tree with IPv6 prefix bytes.
      expect(await resolver.resolve('2001:218::1')).toBeNull();
      const dualJp = await dualCountryWithIpv4Asn.resolve('2001:218::1');
      expect(dualJp).toMatchObject({ countryCode: 'JP', registeredCountryCode: 'JP' });
      expect(Object.hasOwn(dualJp ?? {}, 'autonomousSystemNumber')).toBe(false);

      // Registered-only record never populates countryCode or fabricates city/location.
      const regOnly = await resolver.resolve('93.184.217.10');
      expect(regOnly).toStrictEqual({
        registeredCountryCode: 'DE',
        registeredCountryName: 'Germany',
        registeredCountryGeonameId: 2921044,
        localizedNames: { registeredCountry: { en: 'Germany' } },
      });
      expect(Object.hasOwn(regOnly ?? {}, 'countryCode')).toBe(false);
      expect(Object.hasOwn(regOnly ?? {}, 'city')).toBe(false);
    } finally {
      await resolver.close();
      await dualCountryWithIpv4Asn.close();
    }

    // Custom peer-neutral GeoIpReaders continue to receive mapped IPv4 verbatim.
    const seen: string[] = [];
    const custom = createGeoIpResolver({
      paths: {},
      reload: false,
      loader: {
        revision: () => 'custom-1',
        open: () => ({
          lookup: (ip) => {
            seen.push(ip);
            return { country: { iso_code: 'AM' } };
          },
        }),
      },
    });
    try {
      await custom.start(resourceContext());
      expect((await custom.resolve('::ffff:93.184.216.34'))?.countryCode).toBe('AM');
      expect(seen).toEqual(['::ffff:93.184.216.34']);
    } finally {
      await custom.close();
    }
  });

  test('wrong database type and staleness are refused separately on real MMDBs and distinguishable from a ready DB miss', async () => {
    const loader = createMaxMindGeoIpLoader();

    // 1. Wrong type refusals (freshness disabled so only type is tested).
    const wrongTypeCases: readonly [MaxMindGeoIpPaths, string][] = [
      [{ city: GEOLITE_COUNTRY }, 'is GeoLite2-Country, not a City database'],
      [{ city: GEOIP2_COUNTRY }, 'is GeoIP2-Country, not a City database'],
      [{ country: GEOIP2_CITY }, 'is GeoIP2-City, not a Country database'],
      [{ country: GEOLITE_ASN }, 'is GeoLite2-ASN, not a Country database'],
      [
        { country: GEOLITE_COUNTRY, asn: GEOLITE_COUNTRY },
        'is GeoLite2-Country, not an ASN database',
      ],
      [
        { country: GEOLITE_COUNTRY, asn: GEOIP2_CITY },
        'is GeoIP2-City, not an ASN database',
      ],
    ];

    for (const [paths, expectedMessage] of wrongTypeCases) {
      const health: string[] = [];
      const resolver = createGeoIpResolver({
        paths,
        loader,
        reload: false,
        freshness: false,
      });
      await resolver.start(resourceContext(health));
      expect(resolver.snapshot().state).toBe('unavailable');
      expect(resolver.snapshot().reloadError).toContain(expectedMessage);
      expect(health).toEqual(['degraded']);
      // Lookup returns null while unavailable, distinguishable from ready miss via snapshot().state.
      expect(await resolver.resolve('2.125.160.216')).toBeNull();
      await resolver.close();
    }

    // Empty databaseType metadata is refused as unreadable rather than formatting an empty type name.
    const dir = await makeTempDir('stitchkit-geo-empty-type-');
    const emptyTypePath = join(dir, 'empty-type.mmdb');
    await writeFile(emptyTypePath, 'fake');
    const emptyTypeLoader = createMaxMindGeoIpLoader({
      loadPeer: async () => ({
        open: async () => ({
          metadata: { databaseType: '   ', buildEpoch: new Date() },
          get: () => null,
        }),
      }),
    });
    const emptyTypeResolver = createGeoIpResolver({
      paths: { country: emptyTypePath },
      loader: emptyTypeLoader,
      reload: false,
      freshness: false,
    });
    await emptyTypeResolver.start(resourceContext());
    expect(emptyTypeResolver.snapshot().state).toBe('unavailable');
    expect(emptyTypeResolver.snapshot().reloadError).toContain(
      'has no readable metadata',
    );
    await emptyTypeResolver.close();

    // Database type token boundaries: hyphen-delimited Country is accepted; substring variants are refused.
    const nowSec = Math.floor(Date.parse('2026-12-20T12:00:00Z') / 1000);
    const boundaryDir = await makeTempDir('stitchkit-geo-type-boundaries-');
    const shieldPath = join(boundaryDir, 'GeoIP2-Country-Shield.mmdb');
    await writeFile(
      shieldPath,
      buildTestMmdb({
        databaseType: 'GeoIP2-Country-Shield',
        buildEpochSeconds: nowSec - 60,
        entries: [{ cidr: '1.1.1.0/24', record: { country: { iso_code: 'AU' } } }],
      }),
    );
    const shieldResolver = createGeoIpResolver({
      paths: { country: shieldPath },
      loader,
      reload: false,
      freshness: false,
    });
    await shieldResolver.start(resourceContext());
    expect(shieldResolver.snapshot().state).toBe('ready');
    expect(shieldResolver.snapshot().databases?.country?.type).toBe(
      'GeoIP2-Country-Shield',
    );
    expect((await shieldResolver.resolve('1.1.1.1'))?.countryCode).toBe('AU');
    await shieldResolver.close();

    for (const badType of ['GeoLite2-Countryside', 'GeoLite2-MyCountry']) {
      const badPath = join(boundaryDir, `${badType}.mmdb`);
      await writeFile(
        badPath,
        buildTestMmdb({
          databaseType: badType,
          buildEpochSeconds: nowSec - 60,
          entries: [{ cidr: '1.1.1.0/24', record: { country: { iso_code: 'AU' } } }],
        }),
      );
      const badResolver = createGeoIpResolver({
        paths: { country: badPath },
        loader,
        reload: false,
        freshness: false,
      });
      await badResolver.start(resourceContext());
      expect(badResolver.snapshot().state).toBe('unavailable');
      expect(badResolver.snapshot().reloadError).toContain(
        `is ${badType}, not a Country database`,
      );
      await badResolver.close();
    }

    // 2. Staleness refusals separately on valid Country MMDBs (real buildEpoch read from each fixture).
    const readBuiltAt = async (path: string): Promise<number> => {
      const probe = createGeoIpResolver({
        paths: { country: path },
        loader,
        reload: false,
        freshness: false,
      });
      await probe.start(resourceContext());
      const builtAt = probe.snapshot().databases?.country?.builtAt;
      await probe.close();
      if (builtAt === undefined) throw new Error(`expected real builtAt for ${path}`);
      return builtAt;
    };
    const geoliteBuiltAt = await readBuiltAt(GEOLITE_COUNTRY);
    const geoip2BuiltAt = await readBuiltAt(GEOIP2_COUNTRY);

    const fresh = createGeoIpResolver({
      paths: { country: GEOLITE_COUNTRY },
      loader,
      reload: false,
      clock: () => geoliteBuiltAt + DAY_MS,
    });
    await fresh.start(resourceContext());
    expect(fresh.snapshot().state).toBe('ready');
    expect(fresh.snapshot().reloadError).toBeUndefined();
    expect((await fresh.resolve('2.125.160.216'))?.countryCode).toBe('GB');
    await fresh.close();

    const stale = createGeoIpResolver({
      paths: { country: GEOLITE_COUNTRY },
      loader,
      reload: false,
      clock: () => geoliteBuiltAt + 9 * DAY_MS,
    });
    await stale.start(resourceContext());
    expect(stale.snapshot().state).toBe('unavailable');
    expect(stale.snapshot().reloadError).toContain('GeoIP country database');
    expect(stale.snapshot().reloadError).toContain('is stale');
    expect(await stale.resolve('2.125.160.216')).toBeNull();
    await stale.close();

    const future = createGeoIpResolver({
      paths: { country: GEOIP2_COUNTRY },
      loader,
      reload: false,
      clock: () => geoip2BuiltAt - DAY_MS,
    });
    await future.start(resourceContext());
    expect(future.snapshot().state).toBe('unavailable');
    expect(future.snapshot().reloadError).toContain('was built in the future');
    await future.close();
  });

  test('required: true rejects start on missing, wrong-type, or stale Country MMDBs and preserves serving without degrading health on later reload failure', async () => {
    const loader = createMaxMindGeoIpLoader();
    const dir = await makeTempDir('stitchkit-geo-required-');
    const missingPath = join(dir, 'missing-country.mmdb');

    const probe = createGeoIpResolver({
      paths: { country: GEOLITE_COUNTRY },
      loader,
      reload: false,
      freshness: false,
    });
    await probe.start(resourceContext());
    const builtAt = probe.snapshot().databases?.country?.builtAt;
    await probe.close();
    if (builtAt === undefined) throw new Error('expected real GeoLite2-Country builtAt');

    const failCases: readonly [MaxMindGeoIpPaths, number, string][] = [
      [{ country: missingPath }, builtAt + DAY_MS, 'ENOENT'],
      [{ country: GEOIP2_CITY }, builtAt + DAY_MS, 'not a Country database'],
      [{ country: GEOLITE_COUNTRY }, builtAt + 9 * DAY_MS, 'is stale'],
    ];
    for (const [paths, nowMs, expected] of failCases) {
      const resolver = createGeoIpResolver({
        paths,
        loader,
        reload: false,
        required: true,
        clock: () => nowMs,
      });
      try {
        await resolver.start(resourceContext());
        throw new Error(`expected required.start to reject (${expected})`);
      } catch (error) {
        expect(error).toBeInstanceOf(Error);
        expect(instanceOf(error, Error).message).toContain(
          'GeoIP databases are required and none loaded',
        );
        expect(instanceOf(error, Error).message).toContain(expected);
        expect(instanceOf(error, Error).cause).toBeInstanceOf(Error);
      } finally {
        await resolver.close();
      }
    }

    // Valid required Country MMDB starts healthy and keeps serving without flipping health on reload failure.
    const livePath = join(dir, 'GeoLite2-Country.mmdb');
    const nowSec = Math.floor(Date.parse('2026-12-20T12:00:00Z') / 1000);
    await writeFile(
      livePath,
      buildTestMmdb({
        databaseType: 'GeoLite2-Country',
        buildEpochSeconds: nowSec - 60,
        entries: [{ cidr: '2.125.160.0/24', record: { country: { iso_code: 'GB' } } }],
      }),
    );
    const health: string[] = [];
    const errors: unknown[] = [];
    const required = createGeoIpResolver({
      paths: { country: livePath },
      loader,
      reload: false,
      required: true,
      clock: () => nowSec * 1000,
      onError: (error) => errors.push(error),
    });
    try {
      await required.start(resourceContext(health));
      expect(required.snapshot().state).toBe('ready');
      expect((await required.resolve('2.125.160.216'))?.countryCode).toBe('GB');

      // Replace atomically with wrong-type DB: reload fails, last-known-good keeps serving, health is not degraded.
      await writeFileAtomic(
        livePath,
        buildTestMmdb({
          databaseType: 'GeoIP2-City',
          buildEpochSeconds: nowSec - 30,
          entries: [{ cidr: '2.125.160.0/24', record: { country: { iso_code: 'FR' } } }],
        }),
      );
      expect(await required.reload()).toBe(false);
      expect(required.snapshot().state).toBe('ready');
      expect(required.snapshot().reloadError).toContain('not a Country database');
      expect((await required.resolve('2.125.160.216'))?.countryCode).toBe('GB');
      expect(errors).toHaveLength(1);
      expect(health).toEqual([]);
    } finally {
      await required.close();
    }
  });
});
