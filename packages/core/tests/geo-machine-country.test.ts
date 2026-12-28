import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { Reader as MaxMindReader } from 'maxmind';
import {
  countryCodeToFlag,
  createMachineCountryDetector,
  detectMachineCountry,
  lookupServerCountry,
  MachineCountrySchema,
  machineShortName,
  SERVER_COUNTRY_EMBEDDED_FILE,
  serverCountryDatabasePath,
} from '../src/entrypoints/geo';
import {
  MachineCountrySchema as ContractMachineCountrySchema,
  countryCodeToFlag as contractCountryCodeToFlag,
  machineShortName as contractMachineShortName,
} from '../src/entrypoints/geo/contract';
import { openMmdbCountryReader } from '../src/geo/mmdb';

const SAMPLE_ZONE_TAB = [
  '# sample zone.tab',
  'AM\t+4011+04430\tAsia/Yerevan',
  'DE\t+5230+01322\tEurope/Berlin\tmost of Germany',
  'US\t+404251-0740023\tAmerica/New_York\tEastern (most areas)',
  'XX,YY\t+0000+00000\tTest/Ambiguous',
].join('\n');

describe('machineShortName, countryCodeToFlag and MachineCountrySchema', () => {
  test('formats short names and ISO-2 emoji flags identically on geo and geo/contract', () => {
    expect(machineShortName).toBe(contractMachineShortName);
    expect(countryCodeToFlag).toBe(contractCountryCodeToFlag);
    expect(MachineCountrySchema).toBe(ContractMachineCountrySchema);

    expect(machineShortName('m5')).toBe('M5');
    expect(machineShortName(' dev ')).toBe('DEV');
    expect(machineShortName('nje')).toBe('NJE');
    expect(machineShortName('')).toBe('');

    expect(countryCodeToFlag('AM')).toBe('🇦🇲');
    expect(countryCodeToFlag('de')).toBe('🇩🇪');
    expect(countryCodeToFlag(' us ')).toBe('🇺🇸');
    expect(countryCodeToFlag(null)).toBeNull();
    expect(countryCodeToFlag(undefined)).toBeNull();
    expect(countryCodeToFlag('')).toBeNull();
    expect(countryCodeToFlag('USA')).toBeNull();
    expect(countryCodeToFlag('12')).toBeNull();
    expect(countryCodeToFlag('A1')).toBeNull();
  });

  test('MachineCountrySchema accepts valid paired states and rejects mismatched halves', () => {
    expect(
      MachineCountrySchema.safeParse({ country: 'DE', source: 'ip-database' }).success,
    ).toBe(true);
    expect(
      MachineCountrySchema.safeParse({ country: 'AM', source: 'time-zone' }).success,
    ).toBe(true);
    expect(MachineCountrySchema.safeParse({ country: null, source: null }).success).toBe(
      true,
    );
    expect(MachineCountrySchema.safeParse({ country: 'AM', source: null }).success).toBe(
      false,
    );
    expect(
      MachineCountrySchema.safeParse({ country: null, source: 'time-zone' }).success,
    ).toBe(false);
    expect(
      MachineCountrySchema.safeParse({ country: 'am', source: 'time-zone' }).success,
    ).toBe(false);
  });
});

describe('zero-dependency MMDB v2 country reader', () => {
  test('matches maxmind Reader across IPv4, IPv6, mapped IPv6 and rejects corrupt buffers', () => {
    const dbPath = serverCountryDatabasePath();
    expect(dbPath).toBeDefined();
    expect(SERVER_COUNTRY_EMBEDDED_FILE).toBe('stitchkit/geo/server-country.mmdb.gz');
    if (!dbPath) throw new Error('Expected bundled server-country.mmdb.gz on disk');

    const compressed = new Uint8Array(readFileSync(dbPath));
    const raw = new Uint8Array(gunzipSync(compressed));
    const fromCompressed = openMmdbCountryReader(compressed);
    const fromRaw = openMmdbCountryReader(raw);
    const reference = new MaxMindReader(Buffer.from(raw));

    expect(fromCompressed.metadata.ipVersion).toBe(6);
    expect(fromCompressed.metadata.recordSize).toBe(24);
    expect(fromCompressed.metadata.databaseType).toContain('Country');
    expect(fromRaw.metadata).toEqual(fromCompressed.metadata);

    const probes = [
      '1.1.1.1',
      '8.8.8.8',
      '95.216.1.1',
      '116.203.1.1',
      '::ffff:116.203.1.1',
      '2a01:4f8:c012:1234::1',
      '2606:4700:4700::1111',
      '127.0.0.1',
      '10.0.0.1',
      '192.0.2.1',
      'not-an-ip',
    ];
    for (const ip of probes) {
      const refRaw = reference.get(ip.replace(/^::ffff:/i, ''));
      const refCode =
        refRaw &&
        typeof refRaw === 'object' &&
        'country_code' in refRaw &&
        typeof refRaw.country_code === 'string'
          ? refRaw.country_code
          : null;
      expect(fromCompressed.lookupCountry(ip)).toBe(refCode);
      expect(fromRaw.lookupCountry(ip)).toBe(refCode);
    }

    expect(() => openMmdbCountryReader(new Uint8Array([1, 2, 3]))).toThrow(
      /metadata marker not found/,
    );
  });
});

describe('lookupServerCountry', () => {
  test('resolves public IPv4, IPv6, bracketed IPv6, and IPv4-mapped IPv6 offline', async () => {
    expect(await lookupServerCountry('116.203.1.1')).toBe('DE');
    expect(await lookupServerCountry('95.216.1.1')).toBe('FI');
    expect(await lookupServerCountry('8.8.8.8')).toBe('US');
    expect(await lookupServerCountry('2a01:4f8:c012:1234::1')).toBe('DE');
    expect(await lookupServerCountry('[2606:4700:4700::1111]')).toBe('US');
    expect(await lookupServerCountry('::ffff:116.203.1.1')).toBe('DE');
  });

  test('returns null for private, loopback, CGNAT, link-local, ULA, documentation, and malformed inputs without DNS or DB load', async () => {
    let dnsCalls = 0;
    let dbCalls = 0;
    const opts = {
      resolveHost: async () => {
        dnsCalls += 1;
        return '116.203.1.1';
      },
      database: () => {
        dbCalls += 1;
        return new Uint8Array();
      },
    };
    const nonPublic = [
      '',
      '   ',
      '127.0.0.1',
      '10.0.0.1',
      '172.16.0.1',
      '192.168.1.1',
      '100.64.0.1',
      '169.254.1.1',
      '192.0.2.1',
      '::1',
      'fe80::1',
      'fd00::1',
      'https://example.com/path',
      'bad host name',
    ];
    for (const input of nonPublic) {
      expect(await lookupServerCountry(input, opts)).toBeNull();
    }
    expect(dnsCalls).toBe(0);
    expect(dbCalls).toBe(0);
  });

  test('honours resolveHost, resolveTimeoutMs, database, databasePath, and onError', async () => {
    const dbPath = serverCountryDatabasePath();
    if (!dbPath) throw new Error('Expected bundled server-country.mmdb.gz');
    const dbBytes = new Uint8Array(readFileSync(dbPath));

    expect(
      await lookupServerCountry('node.example.com', {
        resolveHost: async () => ['10.0.0.5', '116.203.1.1'],
        databasePath: dbPath,
      }),
    ).toBe('DE');

    expect(
      await lookupServerCountry('single.example.com', {
        resolveHost: async () => '95.216.1.1',
        database: () => dbBytes,
      }),
    ).toBe('FI');

    const errors: unknown[] = [];
    expect(
      await lookupServerCountry('slow.example.com', {
        resolveTimeoutMs: 15,
        resolveHost: () => new Promise(() => undefined),
        onError: (error) => errors.push(error),
      }),
    ).toBeNull();
    expect(errors.length).toBe(1);

    const dbErrors: unknown[] = [];
    expect(
      await lookupServerCountry('116.203.1.1', {
        database: new Uint8Array([0, 1, 2]),
        onError: (error) => dbErrors.push(error),
      }),
    ).toBeNull();
    expect(dbErrors.length).toBe(1);
  });
});

describe('detectMachineCountry and createMachineCountryDetector', () => {
  test('places a VPS with public IPv4 or IPv6 even when timezone is Etc/UTC', async () => {
    const v4 = await detectMachineCountry({
      networkInterfaces: () => ({
        lo: [{ address: '127.0.0.1', internal: true }],
        eth0: [
          { address: '10.0.0.5', internal: false },
          { address: '116.203.1.1', internal: false },
        ],
      }),
      timeZone: () => 'Etc/UTC',
      zoneTab: () => SAMPLE_ZONE_TAB,
    });
    expect(v4).toEqual({ country: 'DE', source: 'ip-database' });

    const v6 = await detectMachineCountry({
      networkInterfaces: () => ({
        eth0: [
          { address: 'fe80::1', internal: false },
          { address: '2a01:4f8:c012:1234::1', internal: false },
        ],
      }),
      timeZone: () => 'Etc/UTC',
      zoneTab: () => SAMPLE_ZONE_TAB,
    });
    expect(v6).toEqual({ country: 'DE', source: 'ip-database' });
  });

  test('places a NAT laptop via system timezone and zone.tab without loading the IP database', async () => {
    let databaseLoaded = false;
    const result = await detectMachineCountry({
      networkInterfaces: () => ({
        lo0: [{ address: '127.0.0.1', internal: true }],
        en0: [
          { address: '192.168.1.42', internal: false },
          { address: '100.64.10.2', internal: false },
          { address: 'fe80::1', internal: false },
          { address: 'fd12::1', internal: false },
        ],
      }),
      database: () => {
        databaseLoaded = true;
        return new Uint8Array();
      },
      timeZone: () => 'Asia/Yerevan',
      zoneTab: () => SAMPLE_ZONE_TAB,
    });
    expect(result).toEqual({ country: 'AM', source: 'time-zone' });
    expect(databaseLoaded).toBe(false);
  });

  test('returns honest null for NAT + Etc/UTC, unknown timezone, and multi-country zone rows', async () => {
    const nat = () => ({ en0: [{ address: '192.168.1.42', internal: false }] });
    for (const tz of ['Etc/UTC', 'UTC', 'Test/Ambiguous', 'Mars/Olympus', undefined]) {
      const result = await detectMachineCountry({
        networkInterfaces: nat,
        timeZone: () => tz,
        zoneTab: () => SAMPLE_ZONE_TAB,
      });
      expect(result).toEqual({ country: null, source: null });
    }
  });

  test('caches within cacheTtlMs, refreshes immediately on timezone change, and honours clock, databasePath, cacheTtlMs: 0, onError, and clear()', async () => {
    const dbPath = serverCountryDatabasePath();
    if (!dbPath) throw new Error('Expected bundled server-country.mmdb.gz');

    let now = 1_000;
    let currentTz = 'Asia/Yerevan';
    let ifaceCalls = 0;
    let publicIp: string | null = null;

    const detector = createMachineCountryDetector({
      cacheTtlMs: 60_000,
      clock: () => now,
      databasePath: dbPath,
      timeZone: () => currentTz,
      zoneTab: () => SAMPLE_ZONE_TAB,
      networkInterfaces: () => {
        ifaceCalls += 1;
        return publicIp
          ? { eth0: [{ address: publicIp, internal: false }] }
          : { en0: [{ address: '192.168.1.42', internal: false }] };
      },
    });

    expect(await detector.detect()).toEqual({ country: 'AM', source: 'time-zone' });
    expect(ifaceCalls).toBe(1);

    // Cached within TTL when timezone has not changed.
    now += 30_000;
    expect(await detector.detect()).toEqual({ country: 'AM', source: 'time-zone' });
    expect(ifaceCalls).toBe(1);

    // Flight to another timezone refreshes immediately even inside TTL.
    currentTz = 'Europe/Berlin';
    expect(await detector.detect()).toEqual({ country: 'DE', source: 'time-zone' });
    expect(ifaceCalls).toBe(2);

    // After TTL expires, re-evaluates NIC interfaces too.
    publicIp = '95.216.1.1';
    now += 60_001;
    expect(await detector.detect()).toEqual({ country: 'FI', source: 'ip-database' });
    expect(ifaceCalls).toBe(3);

    // clear() forces re-evaluation immediately.
    publicIp = null;
    detector.clear();
    expect(await detector.detect()).toEqual({ country: 'DE', source: 'time-zone' });
    expect(ifaceCalls).toBe(4);

    // cacheTtlMs: 0 disables caching.
    let uncachedCalls = 0;
    const uncached = createMachineCountryDetector({
      cacheTtlMs: 0,
      networkInterfaces: () => {
        uncachedCalls += 1;
        return {};
      },
      timeZone: () => 'Asia/Yerevan',
      zoneTab: () => SAMPLE_ZONE_TAB,
    });
    await uncached.detect();
    await uncached.detect();
    expect(uncachedCalls).toBe(2);

    // Errors in zoneTab / database report through onError and never throw.
    const reported: unknown[] = [];
    const broken = await detectMachineCountry({
      networkInterfaces: () => ({ eth0: [{ address: '116.203.1.1', internal: false }] }),
      database: new Uint8Array([1, 2, 3]),
      timeZone: () => 'Asia/Yerevan',
      zoneTab: () => {
        throw new Error('zone.tab missing');
      },
      onError: (error) => reported.push(error),
    });
    expect(broken).toEqual({ country: null, source: null });
    expect(reported.length).toBe(2);
  });
});
