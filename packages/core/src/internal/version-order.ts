/**
 * The one order of release versions (SemVer 2.0.0), shared by the CLI's self-update and the
 * product installer. Pure: safe in a browser.
 */
interface ParsedVersion {
  numbers: readonly number[];
  prerelease: string | undefined;
}

const SEMVER_PATTERN =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

function parseVersion(value: string): ParsedVersion | undefined {
  const match = SEMVER_PATTERN.exec(value.trim());
  if (!match) return undefined;
  const numbers = [match[1], match[2], match[3]].map((part) => Number(part));
  if (numbers.some((part) => !Number.isSafeInteger(part))) return undefined;
  const prerelease = match[4];
  if (prerelease?.split('.').some((part) => /^0\d+$/.test(part))) {
    return undefined;
  }
  return { numbers, prerelease };
}

/**
 * Compare two versions, or refuse to. `undefined` means "these are not
 * comparable", which the caller reports as unknown rather than guessing an
 * order — an update prompt derived from a guess is worse than no prompt.
 */
export function compareCliVersions(left: string, right: string): number | undefined {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) return undefined;
  for (let index = 0; index < 3; index++) {
    const difference = (a.numbers[index] ?? 0) - (b.numbers[index] ?? 0);
    if (difference !== 0) return difference < 0 ? -1 : 1;
  }
  if (a.prerelease === b.prerelease) return 0;
  // A prerelease precedes its own release: 1.2.0-rc.1 < 1.2.0.
  if (a.prerelease === undefined) return 1;
  if (b.prerelease === undefined) return -1;
  const leftParts = a.prerelease.split('.');
  const rightParts = b.prerelease.split('.');
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index++) {
    const leftPart = leftParts[index];
    const rightPart = rightParts[index];
    if (leftPart === rightPart) continue;
    if (leftPart === undefined) return -1;
    if (rightPart === undefined) return 1;
    const leftNumeric = /^\d+$/.test(leftPart);
    const rightNumeric = /^\d+$/.test(rightPart);
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
    if (leftNumeric) {
      // Numeric prerelease identifiers can exceed Number's exact range.
      const leftDigits = leftPart.replace(/^0+(?=\d)/, '');
      const rightDigits = rightPart.replace(/^0+(?=\d)/, '');
      if (leftDigits.length !== rightDigits.length)
        return leftDigits.length < rightDigits.length ? -1 : 1;
      if (leftDigits === rightDigits) continue;
      return leftDigits < rightDigits ? -1 : 1;
    }
    return leftPart < rightPart ? -1 : 1;
  }
  return 0;
}

/** The order of two versions that are known to be ones; a pair without an order is a defect. */
export function versionOrder(left: string, right: string): number {
  const result = compareCliVersions(left, right);
  if (result === undefined) throw new Error(`cannot compare ${left} with ${right}`);
  return result;
}
