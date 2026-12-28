#!/usr/bin/env bun
/**
 * Refreshes the bundled offline IP-to-country database (`packages/core/geo-data/server-country.mmdb.gz`).
 *
 * Source: `server-country` of `sapics/ip-location-db` (Open Data Commons PDDL 1.0).
 * Verifies the upstream SHA-256 checksum, validates the MaxMind DB v2 structure and metadata
 * with StitchKit's own reader, and atomically writes the gzip-compressed archive.
 */
import { createHash } from 'node:crypto';
import { renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { openMmdbCountryReader } from '../src/geo/mmdb';

const BASE = 'https://github.com/sapics/ip-location-db/releases/download';
const NAME = 'server-country.mmdb';
const DIRECTORY = resolve(import.meta.dir, '..', 'geo-data');
const TARGET = join(DIRECTORY, `${NAME}.gz`);

async function fetchOk(url: string): Promise<Response> {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return response;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

const rawBytes = new Uint8Array(
  await (await fetchOk(`${BASE}/latest/${NAME}`)).arrayBuffer(),
);
const published = (await (await fetchOk(`${BASE}/checksum/${NAME}.sha256`)).text()).split(
  /\s+/,
)[0];
const rawDigest = sha256Hex(rawBytes);
if (!published || rawDigest !== published) {
  throw new Error(
    `Checksum mismatch for ${NAME}: downloaded ${rawDigest}, published ${String(published)}`,
  );
}

const reader = openMmdbCountryReader(rawBytes);
if (!/country/i.test(reader.metadata.databaseType)) {
  throw new Error(`Unexpected MMDB databaseType: ${reader.metadata.databaseType}`);
}

const compressed = new Uint8Array(gzipSync(rawBytes, { level: 9 }));
// Zero out the gzip MTIME header bytes (offsets 4..7) for deterministic output.
compressed[4] = 0;
compressed[5] = 0;
compressed[6] = 0;
compressed[7] = 0;

const staging = join(DIRECTORY, `.${NAME}.gz.next`);
writeFileSync(staging, compressed, { mode: 0o644 });
renameSync(staging, TARGET);

console.log(
  JSON.stringify(
    {
      file: 'packages/core/geo-data/server-country.mmdb.gz',
      databaseType: reader.metadata.databaseType,
      builtAt: new Date(reader.metadata.buildEpoch * 1000).toISOString(),
      rawBytes: rawBytes.byteLength,
      rawSha256: rawDigest,
      gzipBytes: compressed.byteLength,
      gzipSha256: sha256Hex(compressed),
    },
    null,
    2,
  ),
);
