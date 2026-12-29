import { readFile } from 'node:fs/promises';
import { parseCodesignEntitlements } from './entitlements-xml';

const GROUPS = 'keychain-access-groups';
/** With any of these another program can run its code in the app, and read what the group keeps. */
const OPENS_THE_APP = [
  'com.apple.security.get-task-allow',
  'com.apple.security.cs.disable-library-validation',
  'com.apple.security.cs.allow-dyld-environment-variables',
];

/**
 * A keychain group is opened by a profile of Apple inside the app. Without one macOS answers every use of
 * the group with a missing entitlement, long after the build, so it is said here.
 */
export async function assertKeychainGroup({
  entitlementsPath,
  provisioningProfilePath,
  invalid,
}: {
  readonly entitlementsPath: string | undefined;
  readonly provisioningProfilePath: string | undefined;
  readonly invalid: (message: string) => never;
}): Promise<void> {
  if (entitlementsPath === undefined) return;
  // A path nobody can read is named by the signing.
  const xml = await readFile(entitlementsPath, 'utf8').catch(() => null);
  if (xml === null) return;
  const entitlements = parseCodesignEntitlements(xml);
  if (!Object.hasOwn(entitlements, GROUPS)) return;
  if (provisioningProfilePath === undefined)
    invalid(`${GROUPS} needs signing.provisioningProfilePath`);
  const open = OPENS_THE_APP.filter((key) => (entitlements[key] ?? false) !== false);
  if (open.length > 0) invalid(`${GROUPS} does not go together with ${open.join(', ')}`);
}
