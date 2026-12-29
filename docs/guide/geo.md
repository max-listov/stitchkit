---
title: GeoIP
description: A server-only managed GeoIP reader with three observable states and last-known-good generation reloads.
type: guide
status: active
created: 2026-09-06
updated: 2026-12-20 16:40 +04:00
---

# GeoIP

`stitchkit/geo` is a server-only, evolving entrypoint for reading local GeoIP
databases without making a database vendor part of the framework contract. It
exposes a managed resolver, a peer-neutral reader boundary and an optional
MaxMind adapter.

## MaxMind

Install `maxmind` only in applications that use the adapter:

```bash
bun add maxmind
```

Create one resolver and place it in the application resource graph. Pass **exactly
one** geographic database — `city` or `country` — plus an optional `asn` database:

```ts
import { createApplication } from 'stitchkit/application';
import { createGeoIpResolver, createMaxMindGeoIpLoader } from 'stitchkit/geo';

// City + optional ASN
const cityGeo = createGeoIpResolver({
  paths: {
    city: '/srv/geo/GeoLite2-City.mmdb',
    asn: '/srv/geo/GeoLite2-ASN.mmdb',
  },
  loader: createMaxMindGeoIpLoader(),
  onError(error) {
    logger.warn('GeoIP reader unavailable', { error });
  },
});

// Country only (no City database needed)
const countryGeo = createGeoIpResolver({
  paths: {
    country: '/srv/geo/GeoLite2-Country.mmdb',
  },
  loader: createMaxMindGeoIpLoader(),
});

// Country + ASN
const countryAsnGeo = createGeoIpResolver({
  paths: {
    country: '/srv/geo/GeoLite2-Country.mmdb',
    asn: '/srv/geo/GeoLite2-ASN.mmdb',
  },
  loader: createMaxMindGeoIpLoader(),
});

const application = createApplication({ resources: [countryGeo] });
```

The loader imports the optional peer lazily. The geographic database (`city` or
`country`) and optional `asn` file open as one revision: if either changes during
the open, the incomplete generation is discarded. TypeScript rejects omitting both
`city` and `country` or supplying both at once; at runtime `createMaxMindGeoIpLoader`
also validates non-empty string paths and throws `TypeError` for missing,
simultaneous, blank, or non-string paths (through `createGeoIpResolver`, that refusal
sets `state: 'unavailable'` and `reloadError`, or rejects `start()` with `cause: TypeError`
when `required: true`).

Each file must declare the type its path names — a City database (`GeoLite2-City`,
`GeoIP2-City`) under `city`, a Country database (`GeoLite2-Country`,
`GeoIP2-Country`) under `country`, and an ASN database (`GeoLite2-ASN`) under
`asn` — so swapped paths, or a Country database where a City one belongs (and vice
versa), are refused rather than answering with half a place.

## Freshness and reloads

```ts
const geo = createGeoIpResolver({
  paths,
  loader: createMaxMindGeoIpLoader(),
  reload: { intervalMs: 5 * 60_000 }, // default 60 000; `false` never re-reads
  freshness: { maxAgeMs: 14 * 24 * 60 * 60_000 }, // default 8 days; `false` accepts any age
});
```

From `activate()` on, the resolver re-reads its files every 60 seconds and swaps
in a generation when they changed, so a process does not answer for months from
the files it found at start. `reload: false` keeps the first generation.

A database states when its vendor built it. A file built more than `maxAgeMs`
ago — 8 days unless `freshness` says otherwise — or in the future is refused as a
failed load: at start the resolver is `unavailable`, later the previous files keep
serving with `reloadError` set. A database its updater keeps current is days
old; one past the limit means the updater stopped. Files that age past the
limit while they serve also set `reloadError`, reported to `onError` once, and keep
answering. `freshness: false` accepts any build date, for a fixed test database.

A file refused for what it holds — too old, of the wrong type, without readable
metadata — is not opened again while it stays as it is on disk: the next tick
neither reads it nor calls `onError`, and a replaced file (new size or
modification time) is opened at once. A file built in the future is tried again
once that time has come. A failure outside the file, such as a denied read, is
retried on every tick. With `reload: false` there are no ticks: files age, and
`reloadError` says so, only when the application calls `reload()`.

The type rule knows City, Country and ASN databases by name; another MaxMind product, such
as `GeoIP2-Enterprise` or `GeoIP2-ISP`, is read through a custom `GeoIpReaderLoader`.

`snapshot().databases` names the files of the serving generation by path key
(`city` or `country`, plus `asn` when configured), each with its `path`, declared
`type` and `builtAt` (epoch milliseconds), so a health check reports their type
and age without opening them or exposing any client IP:

```ts
const snapshot = geo.snapshot();
const primary = snapshot.databases?.country ?? snapshot.databases?.city;
health.geo = {
  state: snapshot.state,
  type: primary?.type ?? null,
  builtAt: primary?.builtAt ?? null,
  ageMs: primary ? Date.now() - primary.builtAt : null,
  reloadError: snapshot.reloadError ?? null,
};
```

A custom reader reports its files the same way through `GeoIpReader.databases`;
a reader that names none is not checked for age.

### Atomic file updates across nodes

To update databases on one or more nodes without restarting processes or exposing
half-written files to `reload()`:

1. **Single database file (`country` or `city` alone):** distribute the new `.mmdb`
   to each node into a temporary file on the **same filesystem** as the target path,
   `fsync` it, and replace the target atomically with `rename(tmp, target)`.
2. **Paired databases (`country` + `asn` or `city` + `asn`):** place the new pair
   into a versioned directory (`releases/<version>/`) and flip a directory symlink
   atomically (`ln -s releases/<version> current.next && mv -Tf current.next current`;
   avoid `ln -sfn`, which briefly unlinks the target). Point `paths` through
   `current/...` so `createMaxMindGeoIpLoader` checks `realpath` + `stat` before and
   after opening and swaps both files as one generation.

Each node's resolver picks up the new inode/target on the next reload tick, verifies
type and `buildEpoch` before switching, and keeps the previous generation serving if
the candidate is corrupt, of the wrong type, or stale. When an active generation
ages past `freshness.maxAgeMs`, replacing the file atomically restores `healthy`
state and clears `reloadError` without a process restart.

## Three states

`geo.snapshot()` distinguishes facts that must not be collapsed:

- `uninitialized` — the managed resource has not started, or has closed;
- `unavailable` — no usable database generation could be opened;
- `ready` — lookups use a complete generation.

A refresh failure while a reader is already `ready` preserves that reader and
sets `reloadError`; so do serving files that aged past `freshness.maxAgeMs`. This
is last-known-good service, not a successful refresh. `reloadErrorSince` is when
the current run of failures began, by the resolver's `clock`: further failures
keep it, the next good load clears both.

`createMaxMindGeoIpLoader` names a file it cannot read, path and system code:
`GeoIP database is unavailable: /var/lib/GeoIP/GeoLite2-City.mmdb (ENOENT)`, so an
alert built on `reloadError` says which file to fix. A custom loader whose
`revision()` returns `null` gives the reason without a file; one that knows the
file throws instead, and its message becomes `reloadError`.

By default the resolver starts `unavailable` without its databases and is an
optional resource of the application. It reports `degraded` to the application
while no files serve or the serving ones are last-known-good, and `healthy` once
good files load, so the application's health shows it without an `onError`. An
application that must not run without its databases says so:

```ts
const geo = createGeoIpResolver({ paths, loader, required: true });
```

`start()` then rejects with `reloadError` in its message and the failure as
`cause`, so `createApplication` does not come up; once started, a failed refresh
still keeps the last good files and the resolver stays `healthy` — a degraded
required resource would close the application's admission while those files still
answer — so its failures reach `onError` and `snapshot()` only.

## Lookups

```ts
const readyBefore = geo.snapshot().state === 'ready';
const attribution = await geo.resolve(requestIp);
if (attribution === null && readyBefore) {
  // Valid lookup with no matching record (or non-public address); lookup errors go to `onError`.
}
```

`resolve` returns `null` for invalid, loopback, private, link-local,
zone-scoped and otherwise non-public addresses without querying the reader;
`createMaxMindGeoIpLoader` trims surrounding whitespace, unwraps
IPv4-mapped IPv6 literals (`::ffff:2.125.160.216`, `::ffff:027d:a0d8`) to
canonical IPv4, and skips IPv4-only (`ipVersion: 4`) MaxMind databases for
non-mapped IPv6 addresses, while custom `GeoIpReader`
implementations continue to receive the caller's address verbatim. A database miss or lookup failure also
returns `null`; operational failures go to `onError` and never write client IPs
into `snapshot()`. Reading `geo.snapshot().state` immediately before calling
`geo.resolve(ip)` distinguishes a clean miss against a loaded generation from an
`unavailable` or `uninitialized` reader without a race, because `resolve()` binds
the serving generation synchronously before its first `await`.

A result is a sparse `GeoAttribution`: absent facts have no own property, not
`null` or an own `undefined` value. Country databases populate continent, located
and registered country facts (and optional ASN) without fabricating `city`,
`regionCode`, `postalCode`, `latitude`, `longitude`, `timezone`, or
`accuracyRadiusKm`. City, Country and ASN can be present independently. The default
mapper preserves the complete place snapshot:

| Fields | Meaning |
|--------|---------|
| `continentCode`, `continentName`, `continentGeonameId` | continent code, English name and GeoNames identifier |
| `countryCode`, `countryName`, `countryGeonameId` | the country the database locates the address in; absent when the record locates none |
| `registeredCountryCode`, `registeredCountryName`, `registeredCountryGeonameId` | the country the address block is registered to, a separate fact |
| `regionCode`, `regionName`, `regionGeonameId` | first subdivision |
| `city`, `cityGeonameId`, `postalCode` | city and postal facts; no city is required |
| `latitude`, `longitude`, `timezone`, `accuracyRadiusKm` | coordinates, timezone and accuracy radius in kilometres; zero is a value |
| `autonomousSystemNumber`, `autonomousSystemOrganization` | finite autonomous system number and organisation |
| `localizedNames` | every available language under optional `continent`, `country`, `registeredCountry`, `region` and `city` dictionaries |

No locale is synthesised: without English names, localized dictionaries make a
meaningful result, but `countryName`, `regionName` or `city` stays absent. The
located country is never inferred from the registered one — an application that
wants a country for every address chooses `countryCode ?? registeredCountryCode`
itself, knowing which fact it used. Empty localized groups are omitted. Each field
is validated on its own by the schema: text is nonempty, GeoNames identifiers and
`accuracyRadiusKm` are nonnegative safe integers, latitude and longitude are in
range. A malformed field is omitted without erasing the other valid facts. Unknown
vendor fields are not projected.

A snapshot carries every language the database has: with the eight GeoLite2
languages in all five groups it is 1–1.5 KB of JSON. An application that stores
one per visit and needs fewer languages maps the result to its own shape.

`GeoAttributionSchema` is the strict, readonly Zod owner of the DTO. It lives in
the browser-safe `stitchkit/geo/contract`, so a shared contract validates a stored
or transported snapshot without the server-only resolver. Every field is optional
and readonly; use `.unwrap()` before composing the underlying object schema. The
mapper copies localized dictionaries, so later reader mutations do not change a
snapshot. An empty or unrecognised record returns `null`.

An explicit `map` callback receives the raw reader result and owns its
answer. The resolver does not apply `GeoAttributionSchema` after a custom mapper,
strip its application fields or replace its returned object.

When a reload succeeds, new lookups move to the new generation immediately — each
`maxmind` reader holds its own isolated cache, and retired readers drop their
references on `close()` so neither old references nor caches return prior
generation data. The previous reader closes only after its in-flight lookups finish.

## A custom reader

Use `GeoIpReaderLoader` when the database is not MaxMind-compatible. `revision`
must identify the complete input generation and return `null` when it cannot be
read. `open` returns a reader for exactly that revision, with `databases` when it
knows their build dates. StitchKit serializes reloads, swaps generations, checks
their age and owns their close lifecycle.

Download schedules, vendor credentials, database licenses, multi-node delivery,
attribution persistence, UI presentation (such as rendering or updating room flags)
and analytics policy belong to the operator and application.

## Offline machine and server country

For fleet daemons and hubs that need to place the current machine or a remote server
without external API calls or the optional `maxmind` peer, `stitchkit/geo` bundles a
zero-dependency MMDB v2 reader over the Open Data Commons PDDL 1.0 `server-country`
database (`packages/core/geo-data/server-country.mmdb.gz`):

```ts
import {
  countryCodeToFlag,
  detectMachineCountry,
  lookupServerCountry,
  machineShortName,
} from 'stitchkit/geo';

const local = await detectMachineCountry();
// { country: 'DE', source: 'ip-database' } on a public VPS (even in Etc/UTC)
// { country: 'AM', source: 'time-zone' } on a NAT laptop via /usr/share/zoneinfo/zone.tab
// { country: null, source: null } when behind NAT with Etc/UTC

const remoteCountry = await lookupServerCountry('203.0.113.10'); // null (documentation range)
const flag = countryCodeToFlag(local.country); // '🇩🇪' or null
const label = machineShortName('dev'); // 'DEV'
```

`detectMachineCountry()` inspects non-internal public IPv4/IPv6 addresses on local network
interfaces first so servers running in `Etc/UTC` are placed accurately offline. Hosts
without a public interface IP skip decompressing the IP database completely and resolve
the system timezone via `/usr/share/zoneinfo/zone.tab` (with single-country fallback to
`zone1970.tab`), refreshing immediately when the timezone changes and re-checking after the
5-minute cache TTL. Use `createMachineCountryDetector()` for an isolated instance with a
custom `cacheTtlMs` or test seams.

A host built into one JavaScript file reads the database from the package installed in a `node_modules`
above it. When compiling a standalone Bun executable with `buildBunProgram`, embed the bundled
database so compiled binaries stay self-contained:

```ts
import {
  SERVER_COUNTRY_EMBEDDED_FILE,
  serverCountryDatabasePath,
} from 'stitchkit/geo';
import { buildBunProgram } from 'stitchkit/service-host';

const dbPath = serverCountryDatabasePath();
await buildBunProgram({
  entry,
  outputPath,
  files: dbPath ? { [SERVER_COUNTRY_EMBEDDED_FILE]: dbPath } : {},
});
```

Browser and shared-contract callers can import `MachineCountrySchema`, `machineShortName`,
and `countryCodeToFlag` from the browser-safe `stitchkit/geo/contract` entrypoint.
