---
title: GeoIP
description: A server-only managed GeoIP reader with three observable states and last-known-good generation reloads.
type: guide
status: active
created: 2026-09-06
updated: 2026-12-17 12:53 +04:00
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

Create one resolver and place it in the application resource graph:

```ts
import { createApplication } from 'stitchkit/application';
import { createGeoIpResolver, createMaxMindGeoIpLoader } from 'stitchkit/geo';

const geo = createGeoIpResolver({
  paths: {
    city: '/srv/geo/GeoLite2-City.mmdb',
    asn: '/srv/geo/GeoLite2-ASN.mmdb',
  },
  loader: createMaxMindGeoIpLoader(),
  onError(error) {
    logger.warn('GeoIP reader unavailable', { error });
  },
});

const application = createApplication({ resources: [geo] });
```

The loader imports the optional peer lazily. City and optional ASN files open
as one revision: if either changes during the open, the incomplete generation
is discarded. Each file must declare the type its path names — a City database
(`GeoLite2-City`, `GeoIP2-City`) under `city`, an ASN database (`GeoLite2-ASN`)
under `asn` — so two swapped paths, or a Country database where the City one
belongs, are refused rather than answering with half a place.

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

The type rule knows City and ASN databases by name; another MaxMind product, such
as `GeoIP2-Enterprise` or `GeoIP2-ISP`, is read through a custom `GeoIpReaderLoader`.

`snapshot().databases` names the files of the serving generation by path key,
each with its `path`, declared `type` and `builtAt` (epoch milliseconds), so a
health check reports their age without opening them:

```ts
const { databases } = geo.snapshot();
health.geoCityBuiltAt = databases?.city?.builtAt ?? null;
```

A custom reader reports its files the same way through `GeoIpReader.databases`;
a reader that names none is not checked for age.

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
const attribution = await geo.resolve(requestIp);
```

`resolve` returns `null` for invalid, loopback, private, link-local and otherwise
non-public addresses without querying the reader. A database miss or lookup
failure also returns `null`; `onError` receives operational failures. A result
is a sparse `GeoAttribution`: absent facts have no own property, not `null` or
an own `undefined` value. City and ASN can be present independently. The default
mapper preserves the complete City + ASN place snapshot:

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

When a reload succeeds, new lookups move to the new generation immediately.
The previous reader closes only after its in-flight lookups finish.

## A custom reader

Use `GeoIpReaderLoader` when the database is not MaxMind-compatible. `revision`
must identify the complete input generation and return `null` when it cannot be
read. `open` returns a reader for exactly that revision, with `databases` when it
knows their build dates. StitchKit serializes reloads, swaps generations, checks
their age and owns their close lifecycle.

Download schedules, licenses, database paths, attribution persistence and
analytics policy belong to the application.
