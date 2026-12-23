/**
 * Declared-range verification for `buildClientPackage` installed externals.
 *
 * By default every peer and dependency is checked strictly with `Bun.semver.satisfies`.
 * Naming a package in `proof.allowPrerelease` relaxes only a strict SemVer 2.0.0 prerelease
 * installed for that package by comparing its `major.minor.patch` base release against the
 * declared range, provided the range carries no prerelease comparator on that same tuple.
 *
 * Base-release comparison intentionally differs from `node-semver` `{ includePrerelease: true }`:
 * a local prerelease stamped over the current release (`0.145.2-dev.1`) matches `^0.145.2`,
 * `~0.145.2`, `0.145.2` and `>=0.145.2`, while `0.146.0-dev.1` still fails `<0.146.0` / `^0.145.0`
 * and `0.145.2-dev.1` still fails `<0.145.2`. Range matching itself is delegated to
 * `Bun.semver.satisfies`.
 */
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { safeJsonParse } from '../internal/safe-json';
import { runClientTool } from './client-build';
import { ClientPackageError } from './client-package-contract';
import type { ClientPackageProofInput } from './client-package-proof';

const InstalledManifestSchema = z.object({ version: z.string() });
const RangeChecksSchema = z.array(z.boolean());

const NUMERIC_ID = '(?:0|[1-9]\\d*)';
const PRERELEASE_ID = `(?:${NUMERIC_ID}|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)`;
const BUILD_ID = '[0-9A-Za-z-]+';
const STRICT_SEMVER_PRERELEASE = new RegExp(
  `^(${NUMERIC_ID}\\.${NUMERIC_ID}\\.${NUMERIC_ID})-(${PRERELEASE_ID}(?:\\.${PRERELEASE_ID})*)(?:\\+${BUILD_ID}(?:\\.${BUILD_ID})*)?$`,
);
const BUILD_METADATA = /\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*/g;

/** Runs in Bun, which owns the range grammar its installer applies. */
const RANGE_SCRIPT = `const checks = JSON.parse(await Bun.file('ranges.json').text());
const results = checks.map((entry) => Bun.semver.satisfies(entry.version, entry.range));
process.stdout.write(JSON.stringify(results));
`;

function formatInvalidValue(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value === 'symbol') return String(value);
  try {
    const serialized = JSON.stringify(value);
    if (serialized !== undefined) return serialized;
  } catch {
    // Fall through when JSON.stringify throws (cycles, BigInt, custom toJSON).
  }
  try {
    return String(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
}

/**
 * Snapshot `proof.allowPrerelease` before any tool runs or any earlier archive is removed.
 * Unlike `proof.browserEntries`, an empty array is accepted and means no package is relaxed.
 */
export function planAllowPrerelease(
  selection: readonly string[] | undefined,
  external: ReadonlySet<string>,
): ReadonlySet<string> {
  if (selection === undefined) return new Set();
  if (!Array.isArray(selection)) {
    throw new TypeError(
      'Client package proof.allowPrerelease must be an array of package names',
    );
  }
  const selected = new Set<string>();
  for (let index = 0; index < selection.length; index += 1) {
    const name: unknown = selection[index];
    if (typeof name !== 'string' || !external.has(name) || selected.has(name)) {
      throw new TypeError(
        `Client package proof.allowPrerelease expects distinct declared peer or dependency names, received ${formatInvalidValue(name)}`,
      );
    }
    selected.add(name);
  }
  return selected;
}

/** Return the `major.minor.patch` base release for a strict SemVer 2.0.0 prerelease, else `undefined`. */
export function parsePrereleaseBase(version: string): string | undefined {
  return STRICT_SEMVER_PRERELEASE.exec(version)?.[1];
}

/**
 * Whether `range` contains any prerelease comparator targeting the exact `major.minor.patch` tuple.
 *
 * Build metadata is stripped first so `1.0.0+0.145.2-rc.1` does not match `0.145.2`, and the dash
 * must follow `base` with no space so hyphen ranges such as `1.0.0 - 2.0.0` are not treated as
 * prerelease comparators.
 */
export function hasPrereleaseComparatorForBase(range: string, base: string): boolean {
  const withoutBuild = range.replaceAll(BUILD_METADATA, '');
  // Bun.semver.satisfies accepts leading zeroes in range comparators (e.g. `>=0.145.02-rc.2`).
  const escapedBase = base
    .split('.')
    .map((part) => `0*${part}`)
    .join('\\.');
  return new RegExp(`(?:^|[\\s,|<>=~^])[vV]?${escapedBase}-[0-9A-Za-z-]`).test(
    withoutBuild,
  );
}

interface PendingRangeEntry {
  readonly package: string;
  readonly range: string;
  readonly installed: string;
  readonly allowed: boolean;
  readonly directIndex: number;
  readonly baseIndex: number | undefined;
}

/** Refuse a peer or dependency whose installed version its declared range does not admit. */
export async function proveRanges(
  input: ClientPackageProofInput,
): Promise<Record<string, string>> {
  const { options, consumer, allowPrerelease } = input;
  const declared = { ...options.dependencies, ...options.peerDependencies };
  const names = Object.keys(declared);
  if (names.length === 0) return {};

  const installedVersions: Record<string, string> = {};
  const checks: { version: string; range: string }[] = [];
  const entries: PendingRangeEntry[] = [];
  for (const [name, range] of Object.entries(declared)) {
    // A dependency of the archive may be nested under it; a peer never is.
    const manifest = [join(options.name, 'node_modules', name), name]
      .map((path) => join(consumer, 'node_modules', path, 'package.json'))
      .find((path) => existsSync(path));
    if (manifest === undefined) {
      throw new ClientPackageError(
        'install',
        `Client package was installed without "${name}"`,
        { package: name },
      );
    }
    const installed = InstalledManifestSchema.parse(
      safeJsonParse(await readFile(manifest, 'utf8')),
    ).version;
    installedVersions[name] = installed;
    const directIndex = checks.length;
    checks.push({ version: installed, range });
    const base = parsePrereleaseBase(installed);
    let baseIndex: number | undefined;
    if (base !== undefined && !hasPrereleaseComparatorForBase(range, base)) {
      baseIndex = checks.length;
      checks.push({ version: base, range });
    }
    entries.push({
      package: name,
      range,
      installed,
      allowed: allowPrerelease.has(name),
      directIndex,
      baseIndex,
    });
  }

  await writeFile(join(consumer, 'ranges.json'), JSON.stringify(checks));
  await writeFile(join(consumer, 'ranges.mjs'), RANGE_SCRIPT);
  const ran = await runClientTool(input.step, input.tools.bun, ['ranges.mjs'], consumer);
  if (!ran.ok) {
    throw new ClientPackageError(
      'install',
      `Client package range check failed (exit ${ran.exit}): ${ran.output}`,
      { output: ran.output },
    );
  }
  const results = RangeChecksSchema.parse(safeJsonParse(ran.stdout));
  if (results.length !== checks.length) {
    throw new ClientPackageError(
      'install',
      `Client package range check returned ${results.length} results for ${checks.length} checks`,
    );
  }

  for (const entry of entries) {
    if (results[entry.directIndex] === true) continue;
    const baseMatches =
      entry.baseIndex !== undefined && results[entry.baseIndex] === true;
    if (entry.allowed && baseMatches) continue;
    const hint = baseMatches
      ? `; add ${JSON.stringify(entry.package)} to proof.allowPrerelease to check its base release against the range`
      : '';
    throw new ClientPackageError(
      'peer-range',
      `Client package declares "${entry.package}" as ${entry.range}, ` +
        `but it is built and proven against ${entry.installed}${hint}`,
      { package: entry.package, range: entry.range, installed: entry.installed },
    );
  }
  return installedVersions;
}
