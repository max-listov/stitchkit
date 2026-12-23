import { mkdir, realpath, stat } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { ManagedFilePathSchema, type ManagedFileRef } from '../contract/file-ref';
import { abortReason } from '../internal/abort-race';
import { writeAtomicFileStaged } from '../internal/atomic-file';
import { AtomicFilePublicationError } from '../internal/atomic-publication';
import { assertTimerMs } from '../internal/deadline';
import { errnoOf } from '../internal/errno';
import type { FileObservation } from '../internal/file-observation';
import { assertPositiveSafeInteger } from '../internal/positive-integer';
import { isWithinDir } from '../internal/within-dir';

import { inspectedRef, inspectFile, writeSource } from './file-io';
import { readManagedDescriptor } from './read';

export type { FileObservation } from '../internal/file-observation';

const DEFAULT_MAX_BYTES = 100 * 1024 * 1024;
const DEFAULT_INSPECTION_BYTES = 64 * 1024;
const DEFAULT_INSPECTION_TIMEOUT_MS = 15_000;
export type ManagedFileErrorCode =
  | 'FILE_INVALID_PATH'
  | 'FILE_NOT_FOUND'
  | 'FILE_NOT_REGULAR'
  | 'FILE_OUTSIDE_ROOT'
  | 'FILE_TOO_LARGE'
  | 'FILE_EXISTS'
  | 'FILE_INSPECTION_REJECTED'
  | 'FILE_UNSAFE_LINK'
  | 'FILE_CHANGED'
  | 'FILE_UNSUPPORTED'
  | 'FILE_IO_ERROR';

export class ManagedFileError extends Error {
  constructor(
    public readonly code: ManagedFileErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'ManagedFileError';
  }
}

export interface ManagedFileInspectionInput {
  prefix: Uint8Array;
  declaredMediaType?: string;
  name: string;
  /** Aborts with the caller or the boundary's inspection deadline. */
  signal: AbortSignal;
}

export type ManagedFileInspection = Pick<ManagedFileRef, 'mediaType' | 'name'>;

export type ManagedFileInspector = (
  input: ManagedFileInspectionInput,
) => ManagedFileInspection | Promise<ManagedFileInspection>;

export interface ManagedFileBoundaryConfig {
  /** Directory owned exclusively by the application or trusted OS actor. */
  root: string;
  /** Create the missing final root below an existing trusted parent. Default `false`. */
  createRoot?: boolean;
  maxReadBytes?: number;
  maxWriteBytes?: number;
  inspectionBytes?: number;
  /** Maximum time to wait for a content inspector. Default 15 seconds. */
  inspectionTimeoutMs?: number;
  inspect?: ManagedFileInspector;
  onCleanupError?: (error: unknown) => void;
}

export interface ManagedFileReadOptions {
  /** Include descriptor metadata in the result; default false keeps transport sources unchanged. */
  observe?: boolean;
  /** Refuse a symlink at the requested leaf. Ancestors remain trusted. */
  rejectSymlinks?: boolean;
  /** Require descriptor nlink===1; transient publication links are also refused. */
  singleLink?: boolean;
  /** Compare descriptor metadata around byte read; not a hostile-writer snapshot. */
  stable?: boolean;
  maxBytes?: number;
  signal?: AbortSignal;
}

export interface ManagedFileWriteOptions {
  replace?: boolean;
  durable?: boolean;
  maxBytes?: number;
  mediaType?: string;
  name?: string;
  signal?: AbortSignal;
}

export interface ManagedFileSource {
  ref: ManagedFileRef;
  bytes: Uint8Array;
  /** Included by createManagedFileBoundary when observe is true; custom sources may omit it. */
  observation?: FileObservation;
}

export interface ManagedFileBoundary {
  read(path: string, options?: ManagedFileReadOptions): Promise<ManagedFileSource>;
  write(
    path: string,
    source: Uint8Array | ReadableStream<Uint8Array>,
    options?: ManagedFileWriteOptions,
  ): Promise<ManagedFileRef>;
}

function positiveLimit(
  value: number | undefined,
  fallback: number,
  name: string,
): number {
  const resolved = value ?? fallback;
  assertPositiveSafeInteger(name, resolved);
  return resolved;
}

function filePath(path: string): string {
  const parsed = ManagedFilePathSchema.safeParse(path);
  if (!parsed.success) {
    throw new ManagedFileError('FILE_INVALID_PATH', 'invalid managed-file path');
  }
  return parsed.data;
}

function ioError(message: string, error: unknown): ManagedFileError {
  if (error instanceof ManagedFileError) return error;
  return new ManagedFileError('FILE_IO_ERROR', message, { cause: error });
}

async function realpathOrNull(path: string, message: string): Promise<string | null> {
  try {
    return await realpath(path);
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return null;
    throw ioError(message, error);
  }
}

async function bindRoot(config: ManagedFileBoundaryConfig): Promise<string> {
  const requested = resolve(config.root);
  let canonical = await realpathOrNull(requested, 'failed to resolve managed-file root');

  if (canonical === null && config.createRoot) {
    const parent = await realpathOrNull(
      dirname(requested),
      'failed to resolve managed-file root parent',
    );
    if (parent === null) {
      throw new ManagedFileError('FILE_NOT_FOUND', 'managed-file root parent must exist');
    }
    const parentInfo = await stat(parent).catch((error: unknown) => {
      throw ioError('failed to inspect managed-file root parent', error);
    });
    if (!parentInfo.isDirectory()) {
      throw new ManagedFileError(
        'FILE_NOT_REGULAR',
        'managed-file root parent must be a directory',
      );
    }

    try {
      // Deliberately not recursive: ownership only extends to this final directory.
      await mkdir(requested, { mode: 0o700 });
    } catch (error) {
      // Another boundary may have won the same bootstrap race. The canonical
      // bind and directory check below decide whether that winner is acceptable.
      if (errnoOf(error) !== 'EEXIST') {
        if (errnoOf(error) === 'ENOENT') {
          throw new ManagedFileError(
            'FILE_NOT_FOUND',
            'managed-file root parent must exist',
          );
        }
        throw ioError('failed to create managed-file root', error);
      }
    }
    canonical = await realpathOrNull(requested, 'failed to resolve managed-file root');
  }

  if (canonical === null) {
    throw new ManagedFileError('FILE_NOT_FOUND', 'managed-file root must exist');
  }
  const info = await stat(canonical).catch((error: unknown) => {
    throw ioError('failed to inspect managed-file root', error);
  });
  if (!info.isDirectory()) {
    throw new ManagedFileError(
      'FILE_NOT_REGULAR',
      'managed-file root must be a directory',
    );
  }
  return canonical;
}

async function existingParent(root: string, target: string): Promise<string> {
  const parent = await realpathOrNull(
    dirname(target),
    'failed to resolve managed-file parent directory',
  );
  if (parent === null) {
    throw new ManagedFileError(
      'FILE_NOT_FOUND',
      'managed-file parent directory not found',
    );
  }
  if (!isWithinDir(root, parent)) {
    throw new ManagedFileError(
      'FILE_OUTSIDE_ROOT',
      'managed-file path escapes its boundary',
    );
  }
  const info = await stat(parent).catch((error: unknown) => {
    throw ioError('failed to inspect managed-file parent directory', error);
  });
  if (!info.isDirectory()) {
    throw new ManagedFileError(
      'FILE_NOT_REGULAR',
      'managed-file parent is not a directory',
    );
  }
  return parent;
}

/**
 * Bind one existing application-owned directory as a portable Node/Bun file boundary.
 * Concurrent replacement by another filesystem actor is intentionally outside this
 * portable threat model; use OS-specific descriptor-relative isolation for that case.
 */
export async function createManagedFileBoundary(
  config: ManagedFileBoundaryConfig,
): Promise<ManagedFileBoundary> {
  // Before the root is bound: the deadline of every inspection is a timer.
  assertTimerMs('inspectionTimeoutMs', config.inspectionTimeoutMs);
  const root = await bindRoot(config);
  const maxReadBytes = positiveLimit(
    config.maxReadBytes,
    DEFAULT_MAX_BYTES,
    'maxReadBytes',
  );
  const maxWriteBytes = positiveLimit(
    config.maxWriteBytes,
    DEFAULT_MAX_BYTES,
    'maxWriteBytes',
  );
  const inspectionBytes = positiveLimit(
    config.inspectionBytes,
    DEFAULT_INSPECTION_BYTES,
    'inspectionBytes',
  );
  const inspectionTimeoutMs = config.inspectionTimeoutMs ?? DEFAULT_INSPECTION_TIMEOUT_MS;

  const targetFor = (path: string): { path: string; target: string } => {
    const relative = filePath(path);
    const target = resolve(root, ...relative.split('/'));
    if (!isWithinDir(root, target)) {
      throw new ManagedFileError(
        'FILE_OUTSIDE_ROOT',
        'managed-file path escapes its boundary',
      );
    }
    return { path: relative, target };
  };

  return {
    async read(path, options = {}) {
      const resolved = targetFor(path);
      options.signal?.throwIfAborted();
      let readTarget: string;
      if (options.rejectSymlinks) {
        // Resolve only the trusted parent. Resolving the leaf first would turn a
        // dangling symlink into false absence, or follow a loop before nofollow admission.
        const parent = await existingParent(root, resolved.target);
        readTarget = resolve(parent, basename(resolved.target));
      } else {
        const realTarget = await realpathOrNull(
          resolved.target,
          'failed to resolve managed file',
        );
        if (realTarget === null)
          throw new ManagedFileError('FILE_NOT_FOUND', 'managed file not found');
        if (!isWithinDir(root, realTarget))
          throw new ManagedFileError(
            'FILE_OUTSIDE_ROOT',
            'managed-file path escapes its boundary',
          );
        readTarget = realTarget;
      }
      const maxBytes = positiveLimit(options.maxBytes, maxReadBytes, 'maxBytes');
      try {
        return await readManagedDescriptor(readTarget, resolved.path, maxBytes, options, {
          inspect: config.inspect,
          bytes: inspectionBytes,
          timeoutMs: inspectionTimeoutMs,
        });
      } catch (error) {
        if (options.signal?.aborted) throw abortReason(options.signal);
        if (errnoOf(error) === 'ELOOP')
          throw new ManagedFileError(
            'FILE_UNSAFE_LINK',
            'managed file leaf is a symlink',
            {
              cause: error,
            },
          );
        if (errnoOf(error) === 'ENOENT')
          throw new ManagedFileError('FILE_NOT_FOUND', 'managed file not found');
        throw ioError('failed to read managed file', error);
      }
    },

    async write(path, source, options = {}) {
      options.signal?.throwIfAborted();
      const resolved = targetFor(path);
      const parent = await existingParent(root, resolved.target);
      const maxBytes = positiveLimit(options.maxBytes, maxWriteBytes, 'maxBytes');
      try {
        const staged = await writeAtomicFileStaged(
          resolve(parent, basename(resolved.target)),
          {
            async fill(file) {
              const written = await writeSource(
                file,
                source,
                maxBytes,
                inspectionBytes,
                options.signal,
              );
              const inspection = await inspectFile(
                config.inspect,
                {
                  prefix: written.prefix,
                  ...(options.mediaType ? { declaredMediaType: options.mediaType } : {}),
                  name: options.name ?? basename(resolved.path),
                },
                inspectionTimeoutMs,
                options.signal,
              );
              options.signal?.throwIfAborted();
              return { size: written.size, inspection };
            },
            onCleanupError: config.onCleanupError,
          },
          {
            replace: options.replace ?? false,
            durability: options.durable ? 'directory' : 'none',
          },
        );
        return inspectedRef(resolved.path, staged.size, staged.inspection, {
          mediaType: options.mediaType,
          name: options.name,
        });
      } catch (error) {
        if (error instanceof AtomicFilePublicationError) throw error;
        if (options.signal?.aborted && error === options.signal.reason) throw error;
        if (errnoOf(error) === 'EEXIST')
          throw new ManagedFileError('FILE_EXISTS', 'managed file already exists');
        throw ioError('failed to write managed file', error);
      }
    },
  };
}
