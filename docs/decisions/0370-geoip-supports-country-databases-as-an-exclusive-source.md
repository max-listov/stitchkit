---
title: "ADR 0370 — GeoIP supports Country databases as an exclusive geographic source"
description: "MaxMindGeoIpPaths accepts either city or country (mutually exclusive) plus optional asn, enforces Country database metadata, releases reader buffers on close, and normalizes IPv4-mapped IPv6 addresses before lookup."
type: decision
status: accepted
amends: ["0171", "0367"]
created: 2026-12-20
updated: 2026-12-20
---

# ADR 0370 — GeoIP supports Country databases as an exclusive geographic source

**Relations:** Serves **I7**, **I8**, **I9**, **I13**. Amends [ADR 0171](0171-geoip-swaps-complete-reader-generations.md) and [ADR 0367](0367-a-geoip-database-is-checked-for-age-and-type-and-re-read-by-default.md).

## Context

Applications that need only a peer's country (such as region badges or country-level routing) deploy `GeoLite2-Country` or `GeoIP2-Country` rather than the much larger City database. `MaxMindGeoIpPaths` required `city`, and `createMaxMindGeoIpLoader` accepted only `City` and `ASN` metadata types, forcing a consuming project that passed a Country file to receive `GeoLite2-Country, not a City database` or bypass `stitchkit/geo` with a direct `maxmind` reader.

At the same time, dual-stack servers pass IPv4-mapped IPv6 literals (`::ffff:2.125.160.216`, `::ffff:027d:a0d8`) to `resolve(ip)`: `isPublicIp` judged them as IPv4, but the raw mapped string reached MaxMind's `mmdb-lib` reader, which bypasses the IPv4 subtree on IPv4-only MMDB files (and conversely, `mmdb-lib` walks an IPv4-only tree using the first 32 bits of a non-mapped IPv6 address, colliding `2000::/3` with `32.0.0.0/3`). Custom `GeoIpReader` implementations in consuming projects still expect the caller's verbatim IP string, so normalization belongs inside `createMaxMindGeoIpLoader`. Finally, `createGeoIpResolver` kept a stale `refused` revision entry when disk rolled back to the still-active generation (or became transiently unavailable), and `createMaxMindGeoIpLoader`'s `GeoIpReader.close()` kept closures over the underlying reader buffers after retirement.

## Decision

1. **`MaxMindGeoIpPaths` takes one mutually exclusive geographic source (`city` xor `country`) plus optional `asn`.**
   - TypeScript encodes the choice as an inline union `{ readonly city: string; readonly country?: never; readonly asn?: string } | { readonly country: string; readonly city?: never; readonly asn?: string }`.
   - `createMaxMindGeoIpLoader` validates the same invariant at runtime in both `revision()` and `open()`, throwing `TypeError` for non-objects, missing geographic source, simultaneous `city` and `country`, or empty/non-string paths.
   - `MaxMindGeoIpPaths` is registered in `option-effects.test.ts` so `city`, `country`, and `asn` remain proven load-bearing options.
2. **Strict metadata enforcement extends to `country`.**
   - `createMaxMindGeoIpLoader` requires `databaseType` matching `/(?:^|-)Country(?:-|$)/` (`GeoLite2-Country`, `GeoIP2-Country`, `GeoIP2-Country-Shield`) under `country`, `/(?:^|-)City(?:-|$)/` under `city`, and `/(?:^|-)ASN(?:-|$)/` under `asn`, plus non-blank `databaseType` and a valid `buildEpoch` `Date`.
   - Passing a Country database under `city`, or a City/ASN database under `country`, continues to fail with `GeoIpFileRefusal`.
3. **One attribution schema and one generation mechanism serve both modes.**
   - `GeoAttributionSchema` and `mapGeoIpRecord` stay shared: Country records populate continent, located country (`countryCode` / `countryName` / `countryGeonameId`), separate registered country (`registeredCountryCode` / `registeredCountryName` / `registeredCountryGeonameId`), optional ASN fields, and `localizedNames`, without synthesizing city, region, postal, or coordinate fields.
   - `GeoIpSnapshot` retains its existing shape (`state`, `revision`, `loadedAt`, `databases` with `{ path, type, builtAt }`, `reloadError`, `reloadErrorSince`) and never includes client IPs.
   - `revisionOf` prefixes each file identity with its role (`city:`, `country:`, `asn:`) and reads sequential `realpath` → `stat(resolved, { bigint: true })` using nanosecond `mtimeNs`.
   - `GeoIpReader.close()` drops references to the underlying `maxmind` readers before awaiting close, is idempotent, and makes post-close `lookup()` throw `'GeoIP reader is closed'`.
4. **MaxMind IP normalization, IPv4-only IPv6 guard, and rollback reset.**
   - `createMaxMindGeoIpLoader`'s `lookup(ip)` normalizes addresses through `normalizeIpLiteral(ip)` (trimming whitespace and unwrapping `::ffff:0:0/96` IPv4-mapped IPv6 addresses into canonical dotted-quad IPv4) before calling MaxMind `get(address)`, and skips any reader whose `metadata.ipVersion === 4` when the normalized address is non-mapped IPv6, so IPv4-only and IPv6 MMDBs resolve mapped addresses identically and non-mapped IPv6 never collides with IPv4 ranges — without changing the verbatim address passed to custom `GeoIpReader` implementations.
   - When `reload()` sees disk return to `generation.revision` or fail before observing the refused revision, it clears `refused = undefined` alongside updating `reloadError`, so a later reappearance of a previously refused candidate is evaluated and reported again.

## Why

Extending the existing `stitchkit/geo` loader and resolver keeps one owner for type checking, freshness enforcement, atomic generation swaps, and application health reporting (I8), without duplicating a parallel country-only API or growing the public export surface. Encoding `city` xor `country` in both TypeScript and runtime prevents ambiguous configurations where two geographic sources could disagree (I9). Keeping `GeoIpDatabase` focused on immutable `{ path, type, builtAt }` timestamps avoids drifting age values in frozen snapshots and preserves existing reader contracts (I13).

## Consequences

- Existing `{ city }` and `{ city, asn }` call sites continue to compile and run unchanged.
- Custom `GeoIpReaderLoader<MaxMindGeoIpPaths>` implementations that read `paths.city` directly see `string | undefined` and must handle `paths.city ?? paths.country` (documented as a type-level breaking change in `CHANGELOG.md` and `docs/guide/upgrading.md`).
- `maxmind` remains an optional peer (`declarationPeers: []`, dynamic `import('maxmind')`); it is listed in `packages/core` `devDependencies` solely so the test suite and `bench:geo` exercise the real adapter against Apache-2.0/MIT MaxMind test databases.
