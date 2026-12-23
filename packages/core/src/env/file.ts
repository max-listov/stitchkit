/**
 * One environment file read by an explicit absolute path or given as text,
 * and a bundler's config given the environment it builds with.
 *
 * The file is read by one strict grammar (`file-grammar.ts`), the same in Bun
 * and Node. Only `loadEnvForBundler` writes `process.env`: a bundler's config
 * runs in the process the bundler and its server read.
 */
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BoundedFileReadError, readBoundedFileSync } from '../internal/bounded-file-read';
import { errnoOf } from '../internal/errno';
import { bundlerViewOf } from './define';
import { parseAssignments } from './file-grammar';
import { EnvError } from './issues';
import type {
  EnvDefinition,
  EnvLoadFile,
  EnvLoadOptions,
  EnvShape,
  EnvValues,
} from './types';

/** The largest environment file read: an environment of names and short values, never a data file. */
export const ENV_FILE_MAX_BYTES = 256 * 1024;

const BYTE_ORDER_MARK = '\uFEFF';

/** Why a file that exists could not be read, in the reader's words rather than the guard's. */
const UNREADABLE: Readonly<Record<BoundedFileReadError['code'], string>> = {
  FILE_UNSUPPORTED: 'cannot be read safely on this platform',
  FILE_NOT_REGULAR: 'is not a regular file',
  FILE_UNSAFE_LINK: 'is a link that cannot be followed safely',
  FILE_TOO_LARGE: `is larger than ${ENV_FILE_MAX_BYTES / 1024} KiB`,
  FILE_CHANGED: 'changed while it was being read',
};

/** How an environment file is read and how it stands against the process environment. */
export interface EnvFileOptions {
  /**
   * Whether a missing file is an error. Absent or `false`, a missing file
   * reads as empty — a deployment that supplies the environment itself, a
   * gate run without the file. A file that exists and cannot be read is an
   * error either way.
   */
  readonly required?: boolean;
  /**
   * Which side wins when the file and the process environment both set a
   * name: absent or `'environment'`, the process — what a supervisor or a test
   * supplied; `'file'`, the file — over a long-lived process manager's stale
   * variables. An empty value on either side counts as unset.
   */
  readonly precedence?: EnvLoadFile['precedence'];
}

function absolutePath(path: string | URL): string {
  if (path instanceof URL) {
    if (path.protocol !== 'file:') {
      throw new TypeError(
        `An environment file is a file: URL or a path, not ${path.protocol}`,
      );
    }
    return fileURLToPath(path);
  }
  if (!isAbsolute(path)) {
    throw new TypeError(
      `An environment file path must be absolute; "${path}" would depend on the working directory`,
    );
  }
  return path;
}

function unreadable(file: string, message: string, cause: unknown): EnvError {
  return new EnvError([{ reason: 'file-unreadable', file, message }], { cause });
}

function readBytes(file: string, required: boolean): Uint8Array | undefined {
  try {
    return readBoundedFileSync(file, ENV_FILE_MAX_BYTES).bytes;
  } catch (error) {
    const code = errnoOf(error);
    if (code === 'ENOENT') {
      if (!required) return undefined;
      throw new EnvError([{ reason: 'file-missing', file, message: 'does not exist' }], {
        cause: error,
      });
    }
    if (error instanceof BoundedFileReadError)
      throw unreadable(file, UNREADABLE[error.code], error);
    throw unreadable(file, `cannot be read${code ? ` (${code})` : ''}`, error);
  }
}

/**
 * Read one environment file for `load({ file })`: its assignments, frozen, as
 * `values`, and which side wins. `path` is absolute or a `file:` URL —
 * `new URL('../../.env', import.meta.url)`; a relative path is refused, since
 * against the working directory it names a different file under every launcher.
 */
export function readEnvFile(
  path: string | URL,
  options: EnvFileOptions = {},
): EnvLoadFile & { readonly values: Readonly<Record<string, string>> } {
  return Object.freeze({
    values: readAssignments(absolutePath(path), options.required ?? false),
    precedence: options.precedence ?? 'environment',
  });
}

function readAssignments(
  file: string,
  required: boolean,
): Readonly<Record<string, string>> {
  const bytes = readBytes(file, required);
  if (bytes === undefined) return Object.freeze({});
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (error) {
    throw unreadable(file, 'is not valid UTF-8', error);
  }
  return parseEnvFileText(text, { source: file });
}

/** What an environment file's text is called when a line of it is refused. */
export interface EnvFileTextOptions {
  /** The name the refusal gives the text in place of a path — `'DEPLOY_ENV payload'`. */
  readonly source: string;
}

/**
 * Read environment-file text that arrived without a file — a payload, a secret
 * store's value — by the grammar `readEnvFile` reads a file with. Returns its
 * assignments, frozen; the first line read more than one way throws an
 * `EnvError` naming `source` and the line number, never the line's text.
 */
export function parseEnvFileText(
  text: string,
  options: EnvFileTextOptions,
): Readonly<Record<string, string>> {
  const parsed = parseAssignments(
    text.startsWith(BYTE_ORDER_MARK) ? text.slice(BYTE_ORDER_MARK.length) : text,
  );
  if (!parsed.ok) {
    throw new EnvError([
      {
        reason: 'file-invalid',
        file: options.source,
        message: `line ${parsed.line}: ${parsed.message}`,
      },
    ]);
  }
  return Object.freeze({ ...parsed.values });
}

/** What `loadEnvForBundler` reads: the sources `load` reads on a server, and the values the config computes. */
export interface EnvBundlerOptions<S extends EnvShape = EnvShape>
  extends Pick<EnvLoadOptions, 'file' | 'environment'> {
  /**
   * Declared variables the config computes itself, such as a build id from the
   * commit: they win over the file and the process, and are checked, written
   * and bundled as theirs are.
   */
  readonly values?: { readonly [K in keyof S & string]?: string };
}

/** The environment a bundler's config builds with. */
export interface EnvForBundler<S extends EnvShape> {
  /** Every declared variable, checked as a server reads it: for the config's own settings. */
  readonly env: EnvValues<S>;
  /**
   * The browser values as one entry for the bundler's `define` — Next.js
   * `compiler.define`, Vite `define`; `load` in the browser reads them.
   */
  readonly define: Readonly<Record<string, string>>;
}

/**
 * Load `definition` in a bundler's config: check every variable, write the
 * declared values the file supplies into `process.env` — the process the
 * bundler and its server read, such as Next.js with the root `.env` of a
 * monorepo — and return the browser values for the bundler's `define`. With
 * `environment` given, the values come from it and nothing is written.
 */
export function loadEnvForBundler<S extends EnvShape, P extends string, H extends string>(
  definition: EnvDefinition<S, P, H>,
  options: EnvBundlerOptions<S> = {},
): EnvForBundler<S> {
  const sources = withComputed(options);
  const env = definition.load({ ...sources, isServer: true });
  const view = bundlerViewOf(definition, sources);
  if (options.environment === undefined) {
    for (const [name, value] of Object.entries(view.declared)) {
      if (process.env[name] !== value) process.env[name] = value;
    }
  }
  return Object.freeze({ env, define: view.define });
}

/** The sources with the computed values on top: over the process, and taken out of the file so it cannot win. */
function withComputed(
  options: EnvBundlerOptions,
): Pick<EnvLoadOptions, 'file' | 'environment'> {
  const computed = options.values;
  if (computed === undefined)
    return { file: options.file, environment: options.environment };
  const names = new Set(Object.keys(computed));
  const file = options.file && {
    precedence: options.file.precedence,
    values: Object.fromEntries(
      Object.entries(options.file.values).filter(([name]) => !names.has(name)),
    ),
  };
  return { file, environment: { ...(options.environment ?? process.env), ...computed } };
}
