import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';

/**
 * Safe ambient environment variables forwarded into sandboxed agent commands by default.
 * Secrets (API keys, database URLs, provider tokens, host credentials) are never inherited.
 */
export const DEFAULT_SANDBOX_INHERITED_ENV_KEYS: readonly string[] = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'TERM',
  'COLORTERM',
  'NO_COLOR',
];

export interface SandboxedCommandEnvOptions {
  /** Source environment to filter. Defaults to `process.env`. */
  source?: Readonly<Record<string, string | undefined>>;
  /** Allowlisted variable names copied from `source`. Defaults to {@link DEFAULT_SANDBOX_INHERITED_ENV_KEYS}. */
  inherit?: readonly string[];
  /** Explicit extra variables merged after filtering (overrides inherited values). */
  extra?: Readonly<Record<string, string>>;
  /** Dedicated per-workspace scratch directory exposed as `TMPDIR`, `TMP`, and `TEMP`. */
  scratchDir?: string;
  /**
   * Append `--no-env-file` to `BUN_OPTIONS` so Bun 1.4+ does not abort on EPERM/EACCES
   * when a sandboxed command starts in a workspace containing a masked `.env` file.
   */
  isolateBunEnvFile?: boolean;
}

/** Deterministic per-workspace temporary scratch directory path under the OS temp dir. */
export function defaultSandboxScratchDir(
  workspace: string,
  prefix = 'stitchkit-sandbox',
): string {
  const hash = createHash('sha256')
    .update(path.resolve(workspace))
    .digest('hex')
    .slice(0, 24);
  return path.join(tmpdir(), `${prefix}-${hash}`);
}

/**
 * Construct a clean child environment for a sandboxed command from an explicit allowlist,
 * optional scratch directory, Bun `.env` isolation flag, and caller-supplied overrides.
 */
export function buildSandboxedCommandEnv(
  options: SandboxedCommandEnvOptions = {},
): Record<string, string> {
  const source = options.source ?? process.env;
  const allow = new Set(options.inherit ?? DEFAULT_SANDBOX_INHERITED_ENV_KEYS);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && allow.has(key)) env[key] = value;
  }
  if (options.scratchDir !== undefined) {
    env.TMPDIR = options.scratchDir;
    env.TMP = options.scratchDir;
    env.TEMP = options.scratchDir;
  }
  if (options.extra !== undefined) {
    for (const [key, value] of Object.entries(options.extra)) {
      env[key] = value;
    }
  }
  if (options.isolateBunEnvFile) {
    const existing = env.BUN_OPTIONS?.trim() ?? '';
    if (!existing.split(/\s+/).includes('--no-env-file')) {
      env.BUN_OPTIONS = existing ? `${existing} --no-env-file` : '--no-env-file';
    }
  }
  return env;
}
