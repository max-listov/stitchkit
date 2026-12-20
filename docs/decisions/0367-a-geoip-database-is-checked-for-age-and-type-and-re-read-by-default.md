---
title: "ADR 0367 — A GeoIP database is checked for age and type, and re-read by default"
description: "stitchkit/geo refuses a file built more than eight days ago or in the future, refuses a MaxMind file whose declared type is not its path's, names the serving files with their build dates in the snapshot, and re-reads changed files every 60 seconds unless told otherwise."
type: decision
status: accepted
amendedBy: ["0370"]
created: 2026-12-17
updated: 2026-12-20
---

# ADR 0367 — A GeoIP database is checked for age and type, and re-read by default

**Relations:** Serves **I8**, **I13**. Extends [ADR 0171](0171-geoip-swaps-complete-reader-generations.md).

## Context

Four consuming projects kept their own GeoIP module over `maxmind` instead of `stitchkit/geo`. Each
module did three things the resolver did not:

- it refused a database whose build date was more than eight days old or in the future;
- it refused a file whose declared type was not the one its path was for (City, ASN);
- it re-read changed files every 60 seconds, where `createGeoIpResolver` started no timer unless
  `reload.intervalMs` was given.

Without the first two, a stopped updater or two swapped paths go unnoticed: the process answers from
months-old data, or from an ASN file read as a City one, and every check stays green. Without the third,
a process answers for its whole life from the files it found at start. One application already on
`stitchkit/geo` shipped without `reload` and kept its start-up files. A health check also reported each
file's build date, which the resolver's snapshot did not carry.

## Decision

1. `createGeoIpResolver` re-reads changed files every 60 000 ms from `activate()` on unless `reload`
   gives another `intervalMs`; `reload: false` keeps the first generation.
2. `createGeoIpResolver({ freshness })` refuses a generation that has a file built more than `maxAgeMs`
   ago (default 8 days) or in the future, as a failed load: at start the resolver is `unavailable`; later
   the previous generation keeps serving with `reloadError`. Files that age past the limit while they
   serve set `reloadError` too, reported to `onError` once, and keep answering; with `reload: false` that
   is seen only when the application calls `reload()`. `freshness: false` accepts
   any build date.
3. A reader names its files in `GeoIpReader.databases` (`path`, declared `type`, vendor `builtAt`), and
   `GeoIpSnapshot.databases` carries those of the serving generation. A reader that names none is not
   checked for age.
4. `createMaxMindGeoIpLoader` reads each file's metadata and refuses a `city` file whose declared type
   does not name `City` and an `asn` file whose type does not name `ASN`, or a file without readable
   metadata (amended by ADR 0370: also supports mutually exclusive `country` whose declared type must
   name `Country`, refuses blank `databaseType`, and enforces exclusive `city` xor `country` at runtime).
5. A revision refused for what its files hold — age, type, metadata — is not reopened, nor reported to
   `onError`, while it stays on disk; one refused for a build date in the future is retried once that time
   has come. A failure outside the files, such as a denied read, is retried on every tick.
6. `createGeoIpResolver({ required: true })` makes `start()` reject when no database loaded, and the
   resource is required in the application graph; by default it starts `unavailable` and is optional.
   `snapshot().reloadErrorSince` is when the current run of failures began.
7. A resolver that is not required reports `degraded` through `context.reportHealth` while no files serve
   or the serving ones are last-known-good, and `healthy` once good files load, so an application without
   `onError` still sees it. A required one stays `healthy` once started: a degraded required resource
   closes the application's admission, and the last good files still answer.

## Why

The age and type checks protect the data every lookup returns, so they belong with the one owner of the
lookup, on by default: an application that forgets them is the case they exist for. Refusing stale data
loses places, keeping it hides a broken updater; the projects that had the check all chose to refuse, and
the snapshot keeps the reason. The limit is eight days because that is what they all used. Age is checked
by the resolver, with its clock, so a custom loader gets it by reporting dates; type names are the
MaxMind adapter's, so the adapter checks them.

## Consequences

- A test that serves a fixed database, such as MaxMind's published test files, passes `freshness: false`.
- An application that must not run without its databases passes `required: true` instead of wrapping the
  resolver in a resource of its own; one that runs without them reads `state` and `reloadErrorSince`.
- An application reads build dates from `snapshot().databases` instead of opening the files again.
- The located and the registered country stay separate facts in `GeoAttribution`; a project that stored a
  country for every address keeps choosing `countryCode ?? registeredCountryCode` in its own mapping.
