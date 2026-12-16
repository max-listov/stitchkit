/**
 * One environment file read into a record, by an explicit absolute path.
 *
 * The file is read by one strict grammar (`file-grammar.ts`), the same in Bun
 * and Node, and nothing it holds is written into `process.env`.
 */
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BoundedFileReadError, readBoundedFileSync } from '../internal/bounded-file-read';
import { errnoOf } from '../internal/errno';
import { parseEnvFileText } from './file-grammar';
import { EnvError } from './issues';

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

/** Which environment file to read. */
export interface EnvFileOptions {
  /**
   * Absolute path or `file:` URL of the file. A relative path is refused:
   * resolved against the working directory, it names a different file under
   * every launcher.
   */
  readonly path: string | URL;
  /**
   * Whether a missing file is an error. `false` reads nothing when the file
   * does not exist — a deployment that supplies the environment itself, a
   * gate run without the file. A file that exists and cannot be read is an
   * error either way.
   */
  readonly required: boolean;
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
 * Read one environment file into a frozen record of its assignments. For a
 * composition `load` does not cover; `load({ file })` reads through it.
 */
export function readEnvFile(options: EnvFileOptions): Readonly<Record<string, string>> {
  const file = absolutePath(options.path);
  const bytes = readBytes(file, options.required);
  if (bytes === undefined) return Object.freeze({});
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (error) {
    throw unreadable(file, 'is not valid UTF-8', error);
  }
  if (text.startsWith(BYTE_ORDER_MARK)) text = text.slice(BYTE_ORDER_MARK.length);
  const parsed = parseEnvFileText(text);
  if (!parsed.ok) {
    throw new EnvError([
      { reason: 'file-invalid', file, message: `line ${parsed.line}: ${parsed.message}` },
    ]);
  }
  return Object.freeze({ ...parsed.values });
}
