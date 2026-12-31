/** The keychain of a test and what it signed: `codesign` over files that no certificate touches. */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { z } from 'zod';
import type { MacosCommandResult } from '../../service-host/macos/runner';
import { parsePlist } from './plist';

const SignatureSchema = z.object({
  identifier: z.string(),
  team: z.string(),
  /** Whether the hardened runtime is on. */
  runtime: z.boolean(),
  /** The entitlements it was signed with, as written. */
  entitlements: z.string().optional(),
});
/** Who signed a file, an app or a process of the Mac. */
export type TestMacSignature = z.infer<typeof SignatureSchema>;

const SealSchema = SignatureSchema.extend({ sealed: z.string() });

export const answer = (stdout = '', stderr = '', exitCode = 0): MacosCommandResult => ({
  ...{ stdout, stderr, exitCode },
});

export const developerId = (team: string) =>
  `Developer ID Application: Example (${team})`;

/** An app, or an extension inside one: both are folders that are signed as a whole. */
const isApp = (path: string) =>
  /\.(app|appex)$/.test(path) && statSync(path).isDirectory();
const sealOf = (app: string) => join(app, 'Contents', '_CodeSignature');

/** A value of the `Info.plist` of an app, or of any property list by its path. */
export function plistValue(path: string, key: string): string | undefined {
  const file = /\.(app|appex)$/.test(path) ? join(path, 'Contents', 'Info.plist') : path;
  const record = z
    .record(z.string(), z.unknown())
    .parse(parsePlist(readFileSync(file, 'utf8')));
  const value = record[key];
  return value === undefined ? undefined : String(value);
}

/** What a signature covers here: a file by its bytes, an app by its description, programs and extensions. */
function contentHash(path: string): string {
  const hash = createHash('sha256');
  if (!isApp(path)) return hash.update(readFileSync(path)).digest('hex');
  const description = join(path, 'Contents', 'Info.plist');
  if (existsSync(description)) hash.update(readFileSync(description));
  const programs = join(path, 'Contents', 'MacOS');
  if (existsSync(programs))
    for (const name of readdirSync(programs).sort())
      hash.update(name).update(readFileSync(join(programs, name)));
  const extensions = join(path, 'Contents', 'PlugIns');
  if (existsSync(extensions))
    for (const name of readdirSync(extensions).sort())
      hash.update(name).update(contentHash(join(extensions, name)));
  return hash.digest('hex');
}

export function createSignatures(
  team: string,
  /** A process by its number: its signature stays what it was when the file changes. */
  ofProcess: (pid: number) => TestMacSignature | undefined,
) {
  /** Signatures of single files by their bytes: a copy of a signed program is signed too. */
  const files = new Map<string, TestMacSignature>();

  function sign(path: string, signature: TestMacSignature): void {
    if (isApp(path))
      writeFileSync(
        sealOf(path),
        JSON.stringify({ ...signature, sealed: contentHash(path) }),
      );
    else files.set(contentHash(path), signature);
  }

  type Found = { signature: TestMacSignature; content: string; intact: boolean };
  function find(target: string): Found | undefined {
    if (/^\d+$/.test(target)) {
      const signature = ofProcess(Number(target));
      return signature && { signature, content: target, intact: true };
    }
    if (!existsSync(target)) return undefined;
    const content = contentHash(target);
    if (!isApp(target)) {
      const signature = files.get(content);
      return signature && { signature, content, intact: true };
    }
    if (!existsSync(sealOf(target))) return undefined;
    const { sealed, ...signature } = SealSchema.parse(
      JSON.parse(readFileSync(sealOf(target), 'utf8')),
    );
    return { signature, content, intact: sealed === content };
  }

  function codesign(args: readonly string[]): MacosCommandResult {
    const target = args.at(-1) ?? '';
    const option = (name: string) => {
      const at = args.indexOf(name);
      return at < 0 ? undefined : args[at + 1];
    };
    const identity = option('--sign');
    if (identity !== undefined) {
      // `-` signs without a certificate, and the hash of a certificate names the one of the keychain.
      const named = /\(([A-Z0-9]{10})\)$/.exec(identity)?.[1];
      const entitlements = option('--entitlements');
      sign(target, {
        identifier: isApp(target)
          ? (plistValue(target, 'CFBundleIdentifier') ?? '')
          : (option('--identifier') ?? basename(target)),
        team: named ?? team,
        runtime: args.includes('runtime'),
        ...(entitlements && { entitlements: readFileSync(entitlements, 'utf8') }),
      });
      return answer();
    }
    const found = find(target);
    if (!found) return answer('', `${target}: code object is not signed at all`, 1);
    const { signature, content, intact } = found;
    if (args.includes('--verify')) {
      if (!intact)
        return answer('', `${target}: a sealed resource is missing or invalid`, 1);
      const requirement = args.find((arg) => arg.startsWith('-R='));
      const holds =
        requirement === undefined ||
        (requirement.includes(`= "${signature.team}"`) &&
          (!requirement.includes('identifier "') ||
            requirement.includes(`identifier "${signature.identifier}"`)));
      return holds
        ? answer()
        : answer('', 'does not satisfy its designated Requirement', 3);
    }
    if (args.includes('--entitlements')) return answer(signature.entitlements);
    return answer(
      '',
      [
        `Identifier=${signature.identifier}`,
        `CodeDirectory v=20500 flags=${signature.runtime ? '0x10000(runtime)' : '0x0(none)'}`,
        `CDHash=${createHash('sha1').update(`${signature.identifier}:${content}`).digest('hex')}`,
        `Authority=${developerId(signature.team)}`,
        'Authority=Developer ID Certification Authority',
        'Authority=Apple Root CA',
        `TeamIdentifier=${signature.team}`,
      ].join('\n'),
    );
  }

  return {
    ...{ sign, codesign },
    of: (path: string) => find(path)?.signature,
    contentOf: (path: string) => (existsSync(path) ? contentHash(path) : undefined),
  };
}
