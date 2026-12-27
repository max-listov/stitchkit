import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { errnoOf } from '../../internal/errno';

/** Machine-readable reason why loading or reading an agent instruction failed. */
export const AgentInstructionErrorCodeSchema = z.enum([
  'NOT_FOUND',
  'UNREADABLE',
  'INVALID_PATH',
  'OUTSIDE_ROOT',
  'HIDDEN_PATH',
  'EMPTY_FILE',
  'BINARY_FILE',
  'LIMIT_EXCEEDED',
  'INVALID_FRONTMATTER',
  'SKILL_NAME_MISMATCH',
  'DUPLICATE_SKILL',
  'DUPLICATE_RULE',
  'UNKNOWN_SKILL',
  'SKILL_NOT_OPENED',
]);

/** Union of failure codes reported by `AgentInstructionError`. */
export type AgentInstructionErrorCode = z.infer<typeof AgentInstructionErrorCodeSchema>;

/** Typed failure raised when rules or skills cannot be loaded or read safely. */
export class AgentInstructionError extends Error {
  readonly code: AgentInstructionErrorCode;
  readonly path: string;
  readonly reason: string;

  constructor(
    code: AgentInstructionErrorCode,
    targetPath: string,
    reason: string,
    cause?: unknown,
  ) {
    super(`Agent instruction error (${code}) at ${targetPath}: ${reason}`, {
      ...(cause !== undefined && { cause }),
    });
    this.name = 'AgentInstructionError';
    this.code = code;
    this.path = targetPath;
    this.reason = reason;
  }
}

/** One absolute rule file or skills directory passed to `loadAgentInstructions`. */
export const AgentInstructionSourceSchema = z
  .object({
    path: z.string().min(1),
    optional: z.boolean().optional(),
  })
  .strict();

/** Declared rule file or skills directory source. */
export type AgentInstructionSource = z.infer<typeof AgentInstructionSourceSchema>;

/** Bounds enforced while loading rules, discovering skills, and reading skill files. */
export const AgentInstructionLimitsSchema = z
  .object({
    maxFileBytes: z.int().positive(),
    maxTotalBytes: z.int().positive(),
    maxSkills: z.int().positive(),
    maxSkillFiles: z.int().positive(),
    maxDepth: z.int().nonnegative(),
  })
  .strict();

/** Size and traversal limits for `loadAgentInstructions`. */
export type AgentInstructionLimits = z.infer<typeof AgentInstructionLimitsSchema>;

export const DEFAULT_INSTRUCTION_LIMITS: AgentInstructionLimits = {
  maxFileBytes: 256_000,
  maxTotalBytes: 4_000_000,
  maxSkills: 128,
  maxSkillFiles: 512,
  maxDepth: 8,
};

export interface LoadedTextFile {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly text: string;
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function isAbsenceError(error: unknown): boolean {
  const code = errnoOf(error);
  return code === 'ENOENT' || code === 'ENOTDIR';
}

export function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isContainedWithin(rootDir: string, candidatePath: string): boolean {
  const rel = path.relative(rootDir, candidatePath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export async function readValidatedTextFile(
  canonicalPath: string,
  maxFileBytes: number,
  displayPath = canonicalPath,
): Promise<LoadedTextFile> {
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(canonicalPath);
  } catch (error) {
    throw new AgentInstructionError(
      isAbsenceError(error) ? 'NOT_FOUND' : 'UNREADABLE',
      displayPath,
      errorDetail(error),
      error,
    );
  }
  if (!info.isFile()) {
    throw new AgentInstructionError(
      'INVALID_PATH',
      displayPath,
      'Instruction path must point to a regular file',
    );
  }
  if (info.size > maxFileBytes) {
    throw new AgentInstructionError(
      'LIMIT_EXCEEDED',
      displayPath,
      `File size (${info.size} bytes) exceeds maxFileBytes (${maxFileBytes})`,
    );
  }
  let text: string;
  try {
    text = await readFile(canonicalPath, 'utf8');
  } catch (error) {
    throw new AgentInstructionError(
      isAbsenceError(error) ? 'NOT_FOUND' : 'UNREADABLE',
      displayPath,
      errorDetail(error),
      error,
    );
  }
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > maxFileBytes) {
    throw new AgentInstructionError(
      'LIMIT_EXCEEDED',
      displayPath,
      `File size (${bytes} bytes) exceeds maxFileBytes (${maxFileBytes})`,
    );
  }
  if (text.includes('\0')) {
    throw new AgentInstructionError(
      'BINARY_FILE',
      displayPath,
      'Instruction file contains NUL bytes',
    );
  }
  if (text.trim().length === 0) {
    throw new AgentInstructionError(
      'EMPTY_FILE',
      displayPath,
      'Instruction file is empty or whitespace-only',
    );
  }
  return { path: canonicalPath, sha256: sha256Hex(text), bytes, text };
}

export async function readRuleSource(
  source: AgentInstructionSource,
  limits: AgentInstructionLimits,
): Promise<LoadedTextFile | undefined> {
  if (!path.isAbsolute(source.path)) {
    throw new AgentInstructionError(
      'INVALID_PATH',
      source.path,
      'Rule path must be absolute',
    );
  }
  let canonical: string;
  try {
    canonical = await realpath(source.path);
  } catch (error) {
    if (source.optional && isAbsenceError(error)) return undefined;
    throw new AgentInstructionError(
      isAbsenceError(error) ? 'NOT_FOUND' : 'UNREADABLE',
      source.path,
      errorDetail(error),
      error,
    );
  }
  return readValidatedTextFile(canonical, limits.maxFileBytes, source.path);
}
