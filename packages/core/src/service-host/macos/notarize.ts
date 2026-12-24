/**
 * Sends a signed app, disk image or program to Apple and attaches the answer to it.
 *
 * `notarytool` ends with code 0 also when Apple refuses, so its exit code proves nothing: only the
 * status in its answer does.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { z } from 'zod';
import { assertTimerMs } from '../../internal/deadline';
import { DITTO_PATH, runOrRefuse, XCRUN_PATH } from './app-command';
import { MacosAppError } from './app-error';
import { forgetRegistration } from './launch-services';
import {
  createDefaultMacosCommandRunner,
  isPathWithinDirectory,
  isProtectedMacosSystemPath,
  type MacosCommandRunner,
  macosPathExists,
} from './runner';

/** How the account of the developer signs in to Apple's notary service. */
export type NotaryCredentials =
  /** A profile that `xcrun notarytool store-credentials` keeps in the keychain. */
  | {
      readonly keychainProfile: string;
      /** Absolute path of the keychain with the profile. Default: the login keychain. */
      readonly keychain?: string;
    }
  /** An App Store Connect API key. */
  | {
      /** Absolute path of the `.p8` file. */
      readonly keyPath: string;
      readonly keyId: string;
      /** Required for a team key; Apple refuses it for an individual one. */
      readonly issuer?: string;
    };

/** Options for {@link notarizeMacosApp}. */
export interface NotarizeMacosAppOptions {
  /**
   * Absolute path of what was signed with a Developer ID, the hardened runtime and Apple's
   * timestamp: an `.app`, a `.dmg`, or a program that is a file of its own.
   */
  readonly path: string;
  readonly credentials: NotaryCredentials;
  /** How long to wait for Apple after the upload. Default half an hour. */
  readonly timeoutMs?: number;
  readonly runner?: MacosCommandRunner;
}

/** What Apple accepted. */
export interface NotarizedMacosApp {
  /** Names the submission in `xcrun notarytool log`. */
  readonly submissionId: string;
  /**
   * Whether the answer is attached, so that the first start needs no network. `false` for a
   * program that is a file of its own: macOS asks Apple about it.
   */
  readonly stapled: boolean;
}

const DEFAULT_TIMEOUT_MS = 30 * 60_000;
/** The upload is not part of the wait `notarytool --timeout` counts. */
const UPLOAD_TIMEOUT_MS = 30 * 60_000;
const ARCHIVE_TIMEOUT_MS = 10 * 60_000;

const AnswerSchema = z.object({ id: z.string().min(1), status: z.string().min(1) });
/**
 * The exit code of `notarytool` when its `--timeout` ends. Seen with 1.1.4: standard output is
 * empty, and standard error has the submission as JSON with `id` and `message`, without a status.
 */
const WAIT_ENDED = 124;
const WaitEndedSchema = z.object({ id: z.string().min(1) });
/** The two answers of `notarytool` that end a submission without a ticket. */
const REFUSED = new Set(['Invalid', 'Rejected']);

function signIn(credentials: NotaryCredentials): string[] {
  if ('keychainProfile' in credentials) {
    const { keychainProfile, keychain } = credentials;
    return [
      '--keychain-profile',
      keychainProfile,
      ...(keychain === undefined ? [] : ['--keychain', keychain]),
    ];
  }
  const { keyPath, keyId, issuer } = credentials;
  return [
    '--key',
    keyPath,
    '--key-id',
    keyId,
    ...(issuer === undefined ? [] : ['--issuer', issuer]),
  ];
}

const invalid = (message: string) =>
  new MacosAppError('INVALID_CONFIG', `notarizeMacosApp: ${message}`);

/** Where an app is installed, and not built. */
const isInstalled = (path: string) =>
  isProtectedMacosSystemPath(path) ||
  isPathWithinDirectory(path, join(homedir(), 'Applications'));

function assertOptions({ path, credentials }: NotarizeMacosAppOptions): void {
  if (!path.startsWith('/')) throw invalid(`path must be absolute, got ${path}`);
  for (const [name, value] of Object.entries(credentials)) {
    if (value === undefined) continue;
    // `notarytool` would read the next option as the value, or a value as an option.
    if (value.trim() === '' || value.startsWith('-'))
      throw invalid(`credentials.${name} is empty or starts with a dash`);
    if ((name === 'keyPath' || name === 'keychain') && !value.startsWith('/'))
      throw invalid(`credentials.${name} must be an absolute path`);
  }
}

/** The answer in the output, or `undefined` when `notarytool` did not get that far. */
function answerOf<T>(schema: z.ZodType<T>, output: string): T | undefined {
  try {
    return schema.safeParse(JSON.parse(output)).data;
  } catch {
    return undefined;
  }
}

/** Removes what names the account: an error text goes to logs that other people read. */
function withoutCredentials(text: string, credentials: NotaryCredentials): string {
  return Object.values(credentials)
    .filter((value) => value !== undefined)
    .sort((a, b) => b.length - a.length)
    .reduce((left, value) => left.replaceAll(value, '…'), text);
}

async function submit(
  archive: string,
  { path, credentials }: NotarizeMacosAppOptions,
  runner: MacosCommandRunner,
  timeoutMs: number,
): Promise<string> {
  const name = basename(path);
  const { exitCode, stdout, stderr } = await runner.runCommand(
    XCRUN_PATH,
    [
      'notarytool',
      'submit',
      archive,
      ...signIn(credentials),
      '--wait',
      '--timeout',
      `${Math.ceil(timeoutMs / 1_000)}s`,
      '--output-format',
      'json',
    ],
    { timeoutMs: timeoutMs + UPLOAD_TIMEOUT_MS },
  );
  const answer = answerOf(AnswerSchema, stdout);
  if (answer === undefined && exitCode === WAIT_ENDED) {
    const submissionId = answerOf(WaitEndedSchema, stderr)?.id;
    const next =
      submissionId === undefined
        ? 'xcrun notarytool history with the same credentials lists it'
        : `xcrun notarytool wait ${submissionId} with the same credentials`;
    throw new MacosAppError(
      'NOTARIZATION_PENDING',
      `Apple has not answered about ${name} in time. It goes on: ${next}`,
      { submissionId },
    );
  }
  if (answer === undefined) {
    const said = withoutCredentials(stderr.trim() || stdout.trim(), credentials);
    throw new MacosAppError(
      'COMMAND_FAILED',
      `notarytool did not send ${name} (exit ${exitCode}): ${said || 'no output'}`,
    );
  }
  const { id, status } = answer;
  if (status === 'Accepted') return id;
  if (REFUSED.has(status))
    throw new MacosAppError(
      'NOTARIZATION_REFUSED',
      `Apple refused ${name}: ${status}. The reasons: xcrun notarytool log ${id} with the same credentials`,
      { submissionId: id },
    );
  throw new MacosAppError(
    'NOTARIZATION_PENDING',
    `Apple has not answered about ${name} in time: ${status}. It goes on: xcrun notarytool wait ${id} with the same credentials`,
    { submissionId: id },
  );
}

/**
 * Has Apple check a signed app, waits for the answer, attaches it and verifies that it holds.
 * Run it after `buildMacosApp` and before the app is packed for other Macs.
 *
 * An app or a disk image is changed in place. A refusal is `MacosAppError` with
 * `NOTARIZATION_REFUSED`; no answer in time is `NOTARIZATION_PENDING`, and Apple goes on with that
 * submission. Neither message holds the credentials.
 */
export async function notarizeMacosApp(
  options: NotarizeMacosAppOptions,
): Promise<NotarizedMacosApp> {
  assertOptions(options);
  const { path } = options;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  assertTimerMs('notarizeMacosApp timeoutMs', timeoutMs);
  const runner = options.runner ?? createDefaultMacosCommandRunner();
  if (!(await macosPathExists(path))) throw invalid(`there is nothing at ${path}`);
  const kind = path.toLowerCase();
  const isApp = kind.endsWith('.app');
  const isImage = kind.endsWith('.dmg');

  const work = await mkdtemp(join(tmpdir(), 'stitchkit-notarize-'));
  let submissionId: string;
  try {
    let archive = path;
    if (!isImage) {
      archive = join(work, `${basename(path)}.zip`);
      await runOrRefuse(runner, DITTO_PATH, ['-c', '-k', '--keepParent', path, archive], {
        timeoutMs: ARCHIVE_TIMEOUT_MS,
      });
    }
    submissionId = await submit(archive, options, runner, timeoutMs);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
  if (!isApp && !isImage) return { submissionId, stapled: false };

  try {
    for (const step of ['staple', 'validate'])
      await runOrRefuse(runner, XCRUN_PATH, ['stapler', step, path]);
  } finally {
    // `stapler` makes LaunchServices list the build as an installed app. An app that really is
    // installed stays listed, and a failure to clean up changes nothing about the answer of Apple.
    if (isApp && !isInstalled(path))
      await forgetRegistration({ bundlePath: path, runner }).catch(() => undefined);
  }
  return { submissionId, stapled: true };
}
