/**
 * Named credential profiles for a CLI that talks to more than one deployment.
 *
 * A person picks an environment by name — `--profile prod` — and the whole
 * safety of that gesture rests on one rule that is easy to write the wrong way
 * round: **a name that was given and not found is a refusal, never a
 * substitution.** The convenient version reads as kindness ("only one profile is
 * configured, use it") and is correct exactly while a single profile exists. The
 * day a second appears it becomes a command run against the wrong deployment,
 * with nothing in the output to say so — a consumer hit precisely that, asking
 * for `prod` on a machine holding only `dev` and reading a plausible answer.
 *
 * The distinction has to be drawn here, at resolution. One step later "prod" and
 * "prod by default" are the same string.
 *
 * When no name was given at all, the store resolves an explicit default pointer
 * (`<directory>/.default`, `0600`) if one exists — refusing by name if that
 * default profile is missing or unusable rather than silently picking another —
 * or falls back to the sole configured profile when no default is set. The
 * default stderr notice respects `--quiet`.
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import type { z } from 'zod';
import { AppError } from '../../contract/errors';
import {
  decodeUtf8Strict,
  RegularFileError,
  readRegularFileSync,
} from '../../files/regular-file';
import { writeFileAtomicSync } from '../../internal/atomic-file';
import { errnoOf } from '../../internal/errno';
import { safeJsonParse } from '../../internal/safe-json';
import { writeCliNotice } from './notices';

const PROFILE_SUFFIX = '.json';
const DEFAULT_POINTER_FILE = '.default';
const MAX_DEFAULT_FILE_BYTES = 256;
const FILE_MODE = 0o600;
const DIRECTORY_MODE = 0o700;
const PROFILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Policy controlling whether `write()` records a default profile when no default
 * pointer exists yet (`'explicit'` never writes it automatically; `'first-write'`
 * pins the first configured profile without overwriting an existing pointer).
 */
export type CliProfileDefaultPolicy = 'explicit' | 'first-write';

/** A refusal a CLI can report as an ordinary error result. */
export class CliProfileError extends AppError<'NOT_FOUND' | 'BAD_REQUEST' | 'FORBIDDEN'> {
  constructor(
    message: string,
    code: 'NOT_FOUND' | 'BAD_REQUEST' | 'FORBIDDEN' = 'NOT_FOUND',
    options?: ErrorOptions,
  ) {
    super(code, {
      message,
      status: code === 'NOT_FOUND' ? 404 : code === 'FORBIDDEN' ? 403 : 400,
      ...(options && 'cause' in options ? { cause: options.cause } : {}),
    });
    this.name = 'CliProfileError';
  }
}

export interface CliProfileStoreConfig<TSchema extends z.ZodType> {
  /** Directory holding one `<name>.json` per profile, mode 0700. */
  directory: string;
  /** What one profile file must contain — an address and a credential, typically. */
  schema: TSchema;
  /**
   * How to create a missing profile, in the application's own words. It is
   * printed with the refusal, because "profile not found" without the command
   * that creates it leaves the reader to guess the file format.
   */
  createHint?: (name: string, path: string) => string;
  /** App-owned announcement. The default writes to stderr and honours `--quiet`. */
  announce?: (line: string) => void;
  /**
   * Whether `write()` sets a default profile when no default pointer exists yet.
   * `'explicit'` (the default) leaves default selection to `setDefault()`;
   * `'first-write'` records the first configured profile (or the sole existing
   * profile when a second is added) without overwriting an existing pointer.
   */
  defaultPolicy?: CliProfileDefaultPolicy;
}

export interface ResolvedCliProfile<TValue> {
  name: string;
  path: string;
  value: TValue;
  /** True when no name was asked for and the default or only configured profile was taken. */
  substituted: boolean;
}

export interface CliProfileStore<TValue> {
  directory: string;
  pathFor(name: string): string;
  list(): string[];
  read(name: string): TValue;
  /** Write a profile atomically, creating the directory 0700 and the file 0600. */
  write(name: string, value: unknown): string;
  /** Read the configured default profile name, or `undefined` when no default pointer exists. */
  getDefault(): string | undefined;
  /** Persist `name` as the default profile (`0600`) after verifying it exists and parses. */
  setDefault(name: string): void;
  /** Remove the default profile pointer; a no-op when none exists. */
  clearDefault(): void;
  /** The rule this module exists for. `undefined` means "no name was given". */
  resolve(name: string | undefined): ResolvedCliProfile<TValue>;
}

function isValidProfileName(name: string): boolean {
  return PROFILE_NAME_RE.test(name);
}

function assertProfileName(name: string): void {
  if (!isValidProfileName(name)) {
    throw new CliProfileError(
      `"${name}" is not a usable profile name — letters, digits, dot, dash and underscore`,
      'BAD_REQUEST',
    );
  }
}

function resolveDefaultPolicy(
  policy: CliProfileDefaultPolicy | undefined,
): CliProfileDefaultPolicy {
  if (policy === undefined) return 'explicit';
  if (policy === 'explicit' || policy === 'first-write') return policy;
  throw new TypeError(
    `[stitchkit] createCliProfileStore: invalid defaultPolicy "${String(policy)}" — expected 'explicit' or 'first-write'`,
  );
}

function isDirectoryTarget(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

function serializeProfileValue(name: string, value: unknown): string {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value, null, 2);
  } catch (error) {
    throw new CliProfileError(
      `profile "${name}" value cannot be serialized as JSON`,
      'BAD_REQUEST',
      {
        cause: error,
      },
    );
  }
  if (serialized === undefined) {
    throw new CliProfileError(
      `profile "${name}" value cannot be serialized as JSON`,
      'BAD_REQUEST',
    );
  }
  return `${serialized}\n`;
}

function firstWriteDefaultCandidate(
  existing: readonly string[],
  writtenName: string,
): string | undefined {
  if (existing.length === 0) return writtenName;
  if (existing.length === 1) {
    const only = existing[0];
    return only !== undefined && isValidProfileName(only) ? only : undefined;
  }
  return undefined;
}

function readDefaultPointer(directory: string): string | undefined {
  const defaultPath = join(directory, DEFAULT_POINTER_FILE);
  let bytes: Uint8Array;
  try {
    bytes = readRegularFileSync(defaultPath, {
      limit: MAX_DEFAULT_FILE_BYTES,
      noFollow: true,
      accept: (info) => (info.mode & 0o077) === 0,
    });
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return undefined;
    if (error instanceof RegularFileError) {
      if (error.reason === 'rejected') {
        throw new CliProfileError(
          `default profile pointer is readable by other users — run: chmod 600 ${defaultPath}`,
          'FORBIDDEN',
          { cause: error },
        );
      }
      if (error.reason === 'symbolic-link') {
        throw new CliProfileError(
          `default profile pointer (${defaultPath}) must not be a symbolic link`,
          'FORBIDDEN',
          { cause: error },
        );
      }
      throw new CliProfileError(
        `default profile pointer (${defaultPath}) is not usable: ${error.message}`,
        'BAD_REQUEST',
        { cause: error },
      );
    }
    throw error;
  }

  let text: string;
  try {
    text = decodeUtf8Strict(bytes);
  } catch (error) {
    throw new CliProfileError(
      `default profile pointer (${defaultPath}) is not usable: invalid UTF-8`,
      'BAD_REQUEST',
      { cause: error },
    );
  }

  const trimmed = text.replace(/\r?\n$/, '');
  if (!isValidProfileName(trimmed)) {
    throw new CliProfileError(
      `default profile pointer (${defaultPath}) is not usable: invalid profile name`,
      'BAD_REQUEST',
    );
  }
  return trimmed;
}

function writeDefaultPointer(directory: string, name: string, replace: boolean): void {
  const defaultPath = join(directory, DEFAULT_POINTER_FILE);
  mkdirSync(directory, { recursive: true, mode: DIRECTORY_MODE });
  try {
    writeFileAtomicSync(defaultPath, `${name}\n`, { mode: FILE_MODE, replace });
  } catch (error) {
    const code = errnoOf(error);
    if (!replace && code === 'EEXIST') return;
    if (code === 'EISDIR' || (code === 'EPERM' && isDirectoryTarget(defaultPath))) {
      throw new CliProfileError(
        `default profile pointer (${defaultPath}) is a directory`,
        'BAD_REQUEST',
        { cause: error },
      );
    }
    throw error;
  }
}

function removeDefaultPointer(directory: string): void {
  const defaultPath = join(directory, DEFAULT_POINTER_FILE);
  try {
    unlinkSync(defaultPath);
  } catch (error) {
    const code = errnoOf(error);
    if (code === 'ENOENT') return;
    if (code === 'EISDIR' || (code === 'EPERM' && isDirectoryTarget(defaultPath))) {
      throw new CliProfileError(
        `default profile pointer (${defaultPath}) is a directory`,
        'BAD_REQUEST',
        { cause: error },
      );
    }
    throw error;
  }
}

/** Build a profile store over a directory of `0600` JSON files. */
export function createCliProfileStore<TSchema extends z.ZodType>(
  config: CliProfileStoreConfig<TSchema>,
): CliProfileStore<z.output<TSchema>> {
  const defaultPolicy = resolveDefaultPolicy(config.defaultPolicy);
  const announce = config.announce ?? ((line: string) => writeCliNotice(`${line}\n`));
  const pathFor = (name: string): string => {
    assertProfileName(name);
    return join(config.directory, `${name}${PROFILE_SUFFIX}`);
  };

  const list = (): string[] => {
    if (!existsSync(config.directory)) return [];
    return readdirSync(config.directory)
      .filter((entry) => entry.endsWith(PROFILE_SUFFIX))
      .map((entry) => entry.slice(0, -PROFILE_SUFFIX.length))
      .sort();
  };

  const read = (name: string): z.output<TSchema> => {
    const path = pathFor(name);
    if (!existsSync(path)) {
      throw new CliProfileError(missingMessage(name, path, config));
    }
    // A profile holds a credential. A file anyone on the machine can read is a
    // leak whether or not it is ever read, and saying so is cheaper than the
    // incident.
    const mode = statSync(path).mode & 0o077;
    if (mode !== 0) {
      throw new CliProfileError(
        `profile "${name}" is readable by other users — run: chmod 600 ${path}`,
        'FORBIDDEN',
      );
    }
    const parsed = safeJsonParse(readFileSync(path, 'utf8'));
    const result = config.schema.safeParse(parsed);
    if (!result.success) {
      const issue = result.error.issues[0];
      const field = issue?.path.join('.');
      throw new CliProfileError(
        `profile "${name}" (${path}) is not usable: ${field ? `${field}: ` : ''}${issue?.message ?? 'invalid'}`,
        'BAD_REQUEST',
      );
    }
    return result.data;
  };

  const getDefault = (): string | undefined => readDefaultPointer(config.directory);

  return {
    directory: config.directory,
    pathFor,
    list,
    read,
    write(name, value) {
      const path = pathFor(name);
      const body = serializeProfileValue(name, value);
      const defaultCandidate =
        defaultPolicy === 'first-write'
          ? firstWriteDefaultCandidate(list(), name)
          : undefined;
      mkdirSync(config.directory, { recursive: true, mode: DIRECTORY_MODE });
      writeFileAtomicSync(path, body, { mode: FILE_MODE });
      if (defaultCandidate !== undefined) {
        writeDefaultPointer(config.directory, defaultCandidate, false);
      }
      return path;
    },
    getDefault,
    setDefault(name) {
      read(name);
      writeDefaultPointer(config.directory, name, true);
    },
    clearDefault() {
      removeDefaultPointer(config.directory);
    },
    resolve(name) {
      if (name !== undefined) {
        const path = pathFor(name);
        return { name, path, value: read(name), substituted: false };
      }
      const defaultName = getDefault();
      if (defaultName !== undefined) {
        const path = pathFor(defaultName);
        let value: z.output<TSchema>;
        try {
          value = read(defaultName);
        } catch (error) {
          if (error instanceof CliProfileError) {
            throw new CliProfileError(`default ${error.message}`, error.code, {
              cause: error,
            });
          }
          throw error;
        }
        announce(`[${defaultName}] using the default profile (${path})`);
        return { name: defaultName, path, value, substituted: true };
      }
      const configured = list();
      const only = configured[0];
      if (configured.length === 1 && only !== undefined) {
        const path = pathFor(only);
        const value = read(only);
        announce(`[${only}] using the only configured profile (${path})`);
        return { name: only, path, value, substituted: true };
      }
      if (configured.length === 0) {
        // The example path is built directly: `pathFor` validates a real name,
        // and a placeholder is not one.
        const example = join(config.directory, `<name>${PROFILE_SUFFIX}`);
        throw new CliProfileError(
          `no profile is configured in ${config.directory}${
            config.createHint ? ` — ${config.createHint('<name>', example)}` : ''
          }`,
        );
      }
      throw new CliProfileError(
        `several profiles are configured (${configured.join(', ')}) — name one`,
        'BAD_REQUEST',
      );
    },
  };
}

function missingMessage<TSchema extends z.ZodType>(
  name: string,
  path: string,
  config: CliProfileStoreConfig<TSchema>,
): string {
  const hint = config.createHint ? ` — ${config.createHint(name, path)}` : '';
  return `profile "${name}" is not configured; expected ${path}${hint}`;
}
