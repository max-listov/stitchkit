/**
 * The refusals a coding tool is allowed to hand a model.
 *
 * Every ordinary outcome of these tools used to be a plain `Error`, and
 * `toolResultFromError` scrubs anything that is not an `AppError` down to a bare
 * `INTERNAL_SERVER_ERROR`. That scrub is right — an internal cause must not
 * leave the process — and it left the model blind: a missing file, a snippet
 * that matched three times and a file that already exists all arrived as the
 * same empty server fault. Observed consequence: after two of them a model
 * concluded the tool was unavailable and stopped using it.
 *
 * The boundary is the layer, not the errno. A model is an operator INSIDE the
 * workspace: a refusal phrased from a relative path and the facts of its own
 * request tells it nothing it could not read with `read_file`. So typed
 * refusals are constructed here, in the tool layer, from context this layer
 * knows; `contained-files.ts` stays `AppError`-free, and everything it throws
 * keeps being scrubbed. Default-deny: a cause with no case here is internal.
 */

import {
  AppError,
  STITCH_ERROR_STATUS,
  type StitchErrorCode,
} from '../../contract/errors';
import { ContainedPathChangedError } from '../../internal/contained-files';
import { errnoOf } from '../../internal/errno';

/**
 * The codes a coding tool may hand a model — an allowlist of names, not a
 * second status map.
 *
 * It used to carry its own `code → status` object, and the two maps disagreed
 * where it mattered: `toolErrorFromResult` rebuilds an envelope that crossed a
 * process boundary and reads the status from `STITCH_ERROR_STATUS`, so a
 * refusal missing there arrived as a 500 no matter what this file declared.
 * `satisfies readonly StitchErrorCode[]` now makes that unrepresentable — a
 * refusal code absent from the framework vocabulary is a compile error here.
 */
const REFUSAL_CODES = [
  'BAD_REQUEST',
  'FORBIDDEN',
  'NOT_FOUND',
  'CONFLICT',
  'SANDBOX_UNAVAILABLE',
  'SANDBOX_INSUFFICIENT',
  'SPILL_REFERENCE_UNKNOWN',
] as const satisfies readonly StitchErrorCode[];

export type CodingRefusalCode = (typeof REFUSAL_CODES)[number];

/**
 * Refuse with a reason the model actually receives.
 *
 * `message` is copied INTO `details` on purpose. `toolResultFromError` renders
 * `details: appErr.details ?? { message }` — structured details displace the
 * message entirely, so the natural way to write an informative refusal (a
 * count plus a sentence) would have arrived as `{"occurrences":3}` with no
 * sentence at all. Putting the sentence inside the details it travels with
 * makes that unrepresentable rather than merely discouraged.
 *
 * `hint` is where the *instruction* goes — what to do next — and reaches the
 * model as `_hint` through the Agent tool envelope.
 */
export function codingRefusal(
  code: CodingRefusalCode,
  message: string,
  options: { details?: Record<string, unknown>; hint?: string; cause?: unknown } = {},
): never {
  throw new AppError(code, {
    message,
    status: STITCH_ERROR_STATUS[code],
    details: { message, ...options.details },
    hint: options.hint,
    // The internal cause stays on the thrown error for the mount's `onToolError` and
    // `afterToolCall` hooks; the tool envelope carries only code, details and hint.
    ...('cause' in options && { cause: options.cause }),
  });
}

/** The workspace path a refusal may name — never a host path. */
export function codingPathRefusal(
  code: CodingRefusalCode,
  message: string,
  path: string,
  options: { details?: Record<string, unknown>; hint?: string } = {},
): never {
  codingRefusal(code, message, {
    details: { path, ...options.details },
    ...(options.hint && { hint: options.hint }),
  });
}

/**
 * Translate the two errno families a caller can act on; re-throw the rest.
 *
 * Only these two are ordinary: the path the model named is not there, or a
 * segment of it is not a directory. Everything else — EACCES, ENOSPC, a broken
 * native binding, a root that vanished — is a host-level cause with nothing the
 * model can do about it, and keeps being scrubbed. Default-deny by omission.
 */
export function refuseMissingCodingPath(error: unknown, relative: string): never {
  refuseChangedPath(error, relative);
  const code = errnoOf(error);
  // The containment layer states this one in words rather than an errno, and it
  // is the commonest way a model asks for a directory as if it were a file.
  if (error instanceof Error && error.message.includes('is not a regular file')) {
    codingPathRefusal('BAD_REQUEST', 'This path is not a regular file', relative, {
      hint: 'Use list_directory to see what is here.',
    });
  }
  if (code === 'ENOENT') {
    codingPathRefusal('NOT_FOUND', 'This path does not exist', relative, {
      hint: 'Use list_directory or glob to find the right path.',
    });
  }
  if (code === 'ENOTDIR') {
    codingPathRefusal(
      'BAD_REQUEST',
      'A segment of this path is not a directory',
      relative,
      {
        hint: 'Check the path with list_directory.',
      },
    );
  }
  if (code === 'ELOOP') {
    // `O_NOFOLLOW` reports a symlink this way. Coding tools never follow one —
    // that is how the root stays a boundary — and a model that asked for one
    // needs to be told, not handed an empty fault.
    codingPathRefusal(
      'FORBIDDEN',
      'This path is a symlink, which is not followed',
      relative,
      {
        hint: 'Read or write the target directly, by its own workspace-relative path.',
      },
    );
  }
  // A socket cannot be opened at all: ENXIO on Linux, EOPNOTSUPP on Darwin.
  if (code === 'EISDIR' || code === 'ENXIO' || code === 'EOPNOTSUPP') {
    codingPathRefusal('BAD_REQUEST', 'This path is not a regular file', relative, {
      hint: 'Use list_directory to see what is here.',
    });
  }
  throw error;
}

/**
 * A directory argument (`list_directory` and `glob` paths, `run_command` cwd) that cannot be
 * opened as a directory. Directory capabilities never follow a symlink, so a symlink alias is
 * refused the same way as a file, and the model is told to name the real directory.
 */
export function refuseUnopenableCodingDirectory(error: unknown, relative: string): never {
  const code = errnoOf(error);
  if (code === 'ENOENT') {
    codingPathRefusal('NOT_FOUND', 'This directory does not exist', relative, {
      hint: 'List a parent directory to see what is there.',
    });
  }
  if (code === 'ENOTDIR' || code === 'ELOOP') {
    codingPathRefusal(
      'BAD_REQUEST',
      'This path is not a directory; symlinks are not followed',
      relative,
      {
        hint: 'Name a real directory by its workspace-relative path; list the parent to see what is there.',
      },
    );
  }
  return refuseMissingCodingPath(error, relative);
}

/** The workspace moved while the host decided: the caller's answer is to look again. */
function refuseChangedPath(error: unknown, relative: string): void {
  if (error instanceof ContainedPathChangedError) {
    codingPathRefusal(
      'CONFLICT',
      'This path changed while it was being authorized',
      relative,
      {
        hint: 'Read it again and retry.',
      },
    );
  }
}

/**
 * The write failures a caller can act on: something else occupies the path. A
 * lost race and a stale check end here too, so each has one answer however it
 * was reached. Everything else stays internal, as above.
 */
export function refuseWriteConflict(
  error: unknown,
  relative: string,
  details: Record<string, unknown> = {},
): never {
  refuseChangedPath(error, relative);
  const code = errnoOf(error);
  if (code === 'ENOENT') {
    codingPathRefusal(
      'CONFLICT',
      'This path changed while it was being written',
      relative,
      {
        details,
        hint: 'Read it again and retry.',
      },
    );
  }
  if (code === 'ENOTDIR') {
    codingPathRefusal('CONFLICT', 'A segment of this path is not a directory', relative, {
      details,
      hint: 'Write under a different path, or remove the file blocking it.',
    });
  }
  if (code === 'ELOOP') {
    codingPathRefusal(
      'FORBIDDEN',
      'This path is a symlink, which is not followed',
      relative,
      {
        details,
        hint: 'Write to the target directly, by its own workspace-relative path.',
      },
    );
  }
  if (code === 'EISDIR') {
    codingPathRefusal('CONFLICT', 'This path is a directory', relative, {
      details,
      hint: 'Write to a file path inside it, or choose another name.',
    });
  }
  if (code === 'EEXIST') {
    codingPathRefusal('CONFLICT', 'This file already exists', relative, {
      details,
      hint: 'Pass overwrite: true to replace it, or edit_file to change part of it.',
    });
  }
  throw error;
}

/**
 * Refuse a spill reference the store does not hold.
 *
 * The same failure this module was written for, one layer down. The SQLite
 * spill store threw a bare `TypeError('Unknown spill reference')`, which is not
 * an `AppError`, so `toolResultFromError` scrubbed it to an empty
 * `INTERNAL_SERVER_ERROR`: a model that passed the wrong identifier — a
 * background terminal session id instead of a spill reference — could not tell
 * "fix the argument" from "the store is broken". Observed: it retried the same
 * call three times and declared the tool broken.
 *
 * The reference is echoed back because it is the model's own input: naming it
 * tells the model which of its arguments to replace, and leaks nothing it did
 * not already send. A reference belonging to ANOTHER conversation refuses
 * through this same path — the lookup is scoped by conversation, so a foreign
 * reference is simply absent, and the refusal cannot distinguish the two.
 */
export function refuseUnknownSpillReference(reference: string): never {
  codingRefusal(
    'SPILL_REFERENCE_UNKNOWN',
    `No spilled output is held under \`${reference}\``,
    {
      details: { reference },
      hint: 'Use the reference returned by the command that spilled its output, not a session or call id.',
    },
  );
}
