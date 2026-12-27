/** Who signed a program, and what of its own a program carries. */
import { embeddedFile } from '../../internal/bun-command';
import { MacosAppError } from './app-error';
import { parseCodesignDetails } from './codesign-verify';
import {
  CODESIGN_PATH,
  createDefaultMacosCommandRunner,
  type MacosCommandRunner,
} from './runner';

/** What {@link readMacosSignature} found. */
export interface MacosSignature {
  /** What it is signed as; `null` without a signature. */
  readonly identifier: string | null;
  /** The developer who signed it; `null` without one, as for a program signed only for this Mac. */
  readonly teamIdentifier: string | null;
}

/**
 * Reads who signed a program or an app, and as what. It only reads: whether the signature holds is
 * checked by `verifySignedBundle`, and by `installMacosApp` and `installMacosProgram` themselves.
 *
 * Without `target` it is this running process and not its file, because an update replaces the file
 * while the earlier program still runs.
 */
export async function readMacosSignature(
  target: string | number = process.pid,
  runner: MacosCommandRunner = createDefaultMacosCommandRunner(),
): Promise<MacosSignature> {
  const { stderr } = await runner.runCommand(CODESIGN_PATH, ['-dvvv', String(target)]);
  const { identifier, teamIdentifier } = parseCodesignDetails(stderr);
  return { identifier, teamIdentifier };
}

/** The developer whose apps this program installs when nobody names one: its own. */
export async function ownTeamIdentifier(runner: MacosCommandRunner): Promise<string> {
  const { teamIdentifier } = await readMacosSignature(process.pid, runner);
  if (teamIdentifier !== null) return teamIdentifier;
  throw new MacosAppError(
    'INVALID_CONFIG',
    'teamIdentifier is missing, and this program has no signature of a developer to take it from',
  );
}

/** A file this program carries, or the refusal that says it was built without it. */
export function requireEmbeddedFile(name: string): Blob {
  const file = embeddedFile(name);
  if (file) return file;
  throw new MacosAppError('SOURCE_MISSING', `This program was built without ${name}`);
}
