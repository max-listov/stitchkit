# Bundled offline IP-to-country database

`server-country.mmdb.gz` is a gzip-compressed copy of the `server-country` database from
[`sapics/ip-location-db`](https://github.com/sapics/ip-location-db) (IPv4 and IPv6 in one
MaxMind DB v2 file).

- **License:** Open Data Commons Public Domain Dedication and License (PDDL 1.0) — free to
  redistribute and bundle without attribution.
- **Purpose:** Maps physical server and relay IP addresses to ISO 3166-1 alpha-2 country codes
  for offline machine self-detection (`detectMachineCountry`) and offline server host lookups
  (`lookupServerCountry`) in `stitchkit/geo`.
- **Upstream build epoch:** `2026-12-25T01:12:06.000Z`
- **Uncompressed size:** `7,401,268` bytes
- **Uncompressed SHA-256:** `9ebcb1346eb67cf0c6f86d281184d1fdece0bb780840731bee69512ffa70bdf2`
- **Compressed (`gzip -9 -n`) size:** `3,791,728` bytes
- **Compressed SHA-256:** `c9139992f0e5e2d73d66cbeeebb03ccd714aaa4ba0c491414ccf6f4cd8473d08`

## Refreshing the database

```bash
bun packages/core/scripts/update-server-country-db.ts
```

The refresh script downloads the latest `server-country.mmdb` release, verifies its SHA-256
against the separately published `.sha256` checksum, parses it with StitchKit's own MMDB v2
reader to confirm it is a Country database, and atomically replaces `server-country.mmdb.gz`.
