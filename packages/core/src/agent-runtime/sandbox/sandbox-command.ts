import { existsSync, lstatSync, mkdirSync, type Stats } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { abortReason } from '../../internal/abort-race';
import { errnoOf } from '../../internal/errno';
import { runNativeCommand } from '../../process/command';
import {
  type AgentProcessSandbox,
  type AgentSandboxGrade,
  type AgentSandboxRestriction,
  missingSandboxRestrictions,
  probeAgentProcessSandbox,
} from './sandbox';
import {
  buildSandboxedCommandEnv,
  defaultSandboxScratchDir,
  type SandboxedCommandEnvOptions,
} from './sandbox-command-env';
import { SandboxError } from './sandbox-contract';
import {
  createWorkspacePathPolicy,
  type WorkspacePathPolicy,
  type WorkspacePathPolicyConfig,
} from './sandbox-path-policy';
import type {
  ProcessSandboxCommandSpec,
  ProcessSandboxNetwork,
  ProcessSandboxSpec,
} from './sandbox-process-spec';
import { createProcessSandbox, probeProcessSandbox } from './sandbox-process-wrapper';

const PROBE_CMD_TIMEOUT_MS = 10_000;
const PROBE_CMD_MAX_OUTPUT_BYTES = 64 * 1024;

export interface CommandSandboxConfig {
  /** Shared workspace path policy (or inline config used to construct one). */
  policy: WorkspacePathPolicy | WorkspacePathPolicyConfig;
  /** Outbound network policy (`'deny'` by default, fail-closed). */
  network?: ProcessSandboxNetwork;
  /** Additional read-only host paths (e.g. runtime binaries or dependency stores). */
  readOnlyPaths?: readonly string[];
  /** Additional writable directories outside `workspace` and `scratchDir`. */
  writableDirs?: readonly string[];
  /** Additional write-denied paths inside writable mounts (e.g. `.git/hooks`, `.git/config`). */
  denyWritePaths?: readonly string[];
  /** Private per-workspace scratch directory; defaults to {@link defaultSandboxScratchDir}. */
  scratchDir?: string;
  /** Optional isolated `HOME` directory inside the sandbox. */
  homeDir?: string;
  /** Environment filtering and extra variable options. */
  env?: Omit<SandboxedCommandEnvOptions, 'scratchDir'>;
  /** Explicit Linux `bwrap` binary path. */
  bwrapExecutable?: string;
  /** Explicit macOS `sandbox-exec` binary path. */
  sandboxExecExecutable?: string;
  /** Override default OS system read-only paths. */
  systemReadOnlyPaths?: readonly string[];
  /** Override detected platform (primarily for deterministic unit testing). */
  platform?: NodeJS.Platform;
}

export interface AgentCommandSandbox extends AgentProcessSandbox {
  readonly policy: WorkspacePathPolicy;
  readonly scratchDir: string;
  /** Wrap one command with a fresh workspace security inventory and strict read-allowlist isolation. */
  wrapCommand(command: ProcessSandboxCommandSpec): Promise<ProcessSandboxCommandSpec>;
}

function isWorkspacePathPolicy(
  value: WorkspacePathPolicy | WorkspacePathPolicyConfig,
): value is WorkspacePathPolicy {
  return 'scanSecurityPaths' in value && typeof value.scanSecurityPaths === 'function';
}

function ensureOwnerOnlyScratchDir(scratchDir: string): void {
  let existing: Stats | undefined;
  try {
    existing = lstatSync(scratchDir);
  } catch (error) {
    if (errnoOf(error) !== 'ENOENT') {
      throw new SandboxError(
        'SANDBOX_PATH',
        `Cannot inspect scratchDir "${scratchDir}": ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }
  if (!existing) {
    mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
    existing = lstatSync(scratchDir);
  }
  if (existing.isSymbolicLink() || !existing.isDirectory()) {
    throw new SandboxError(
      'SANDBOX_PATH',
      `Sandbox scratchDir "${scratchDir}" must be a real directory, not a symlink or file`,
    );
  }
  if (typeof process.getuid === 'function' && existing.uid !== process.getuid()) {
    throw new SandboxError(
      'SANDBOX_PATH',
      `Sandbox scratchDir "${scratchDir}" is owned by uid ${existing.uid}, expected ${process.getuid()}`,
    );
  }
  if ((existing.mode & 0o077) !== 0) {
    throw new SandboxError(
      'SANDBOX_PATH',
      `Sandbox scratchDir "${scratchDir}" must not be group- or world-accessible (mode ${(existing.mode & 0o777).toString(8)})`,
    );
  }
}

async function runBehavioralProbe(config: {
  network: ProcessSandboxNetwork;
  bwrapExecutable?: string;
  sandboxExecExecutable?: string;
  systemReadOnlyPaths?: readonly string[];
  platform: NodeJS.Platform;
}): Promise<AgentSandboxGrade> {
  const availability = await probeProcessSandbox({
    platform: config.platform,
    ...(config.bwrapExecutable !== undefined && {
      bwrapExecutable: config.bwrapExecutable,
    }),
    ...(config.sandboxExecExecutable !== undefined && {
      sandboxExecExecutable: config.sandboxExecExecutable,
    }),
  });
  if (!availability.available) {
    return { grade: 'unavailable', reason: availability.reason };
  }
  const probeRoot = await mkdtemp(path.join(tmpdir(), 'stitchkit-cmd-sandbox-probe-'));
  const workspace = path.join(probeRoot, 'workspace');
  const outside = path.join(probeRoot, 'outside');
  const secret = path.join(workspace, '.env');
  const publicFile = path.join(workspace, 'public.txt');
  const scratchDir = path.join(probeRoot, 'scratch');
  try {
    mkdirSync(workspace, { recursive: true, mode: 0o700 });
    mkdirSync(outside, { recursive: true, mode: 0o700 });
    mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
    await writeFile(secret, 'PROBE_FIXTURE_SECRET', { mode: 0o600 });
    await writeFile(publicFile, 'PROBE_PUBLIC_OK', { mode: 0o600 });

    const sandbox = createProcessSandbox(
      {
        profile: 'workspace-strict',
        readPolicy: 'allowlist',
        inMountDenyPolicy: 'mask',
        workspace,
        privateTmpDir: scratchDir,
        denyPaths: [secret],
        network: config.network,
        ...(config.bwrapExecutable !== undefined && {
          bwrapExecutable: config.bwrapExecutable,
        }),
        ...(config.sandboxExecExecutable !== undefined && {
          sandboxExecExecutable: config.sandboxExecExecutable,
        }),
        ...(config.systemReadOnlyPaths !== undefined && {
          systemReadOnlyPaths: [...config.systemReadOnlyPaths],
        }),
      },
      { platform: config.platform },
    );

    const decoder = new TextDecoder();
    const runProbeCmd = async (
      shCommand: string,
    ): Promise<{ exitCode: number | null; stdout: string }> => {
      const wrapped = await sandbox.wrapCommand({
        executable: '/bin/sh',
        args: ['-c', shCommand],
        cwd: workspace,
        env: buildSandboxedCommandEnv({
          source: { PATH: '/usr/bin:/bin' },
          scratchDir,
        }),
      });
      const result = await runNativeCommand({
        executable: wrapped.executable,
        args: [...wrapped.args],
        cwd: wrapped.cwd,
        env: { ...wrapped.env },
        envPolicy: 'declared-only',
        capture: true,
        timeoutMs: PROBE_CMD_TIMEOUT_MS,
        maxOutputBytes: PROBE_CMD_MAX_OUTPUT_BYTES,
      });
      return {
        exitCode: result.exitCode,
        stdout: decoder.decode(result.stdout),
      };
    };

    // Positive control: prove normal commands and workspace writes succeed inside the sandbox
    // so negative controls cannot pass trivially due to broken execution or missing PATH.
    const positive = await runProbeCmd(
      `cat ${JSON.stringify(publicFile)} && printf ok > ${JSON.stringify(path.join(workspace, 'probe-write.txt'))}`,
    );
    if (positive.exitCode !== 0 || positive.stdout.trim() !== 'PROBE_PUBLIC_OK') {
      return {
        grade: 'unavailable',
        reason: 'sandbox positive control failed inside workspace',
      };
    }

    const held: AgentSandboxRestriction[] = [];
    const gaps: AgentSandboxRestriction[] = [];
    const secretCheck = await runProbeCmd(`cat ${JSON.stringify(secret)}`);
    const secretRefused =
      secretCheck.exitCode !== 0 && !secretCheck.stdout.includes('PROBE_FIXTURE_SECRET');
    (secretRefused ? held : gaps).push('secrets-hidden');
    const escapedPath = path.join(outside, 'escaped');
    const writeCheck = await runProbeCmd(`touch ${JSON.stringify(escapedPath)}`);
    const writeRefused = writeCheck.exitCode !== 0 && !existsSync(escapedPath);
    (writeRefused ? held : gaps).push('write-contained');
    held.push('process-contained');
    if (config.network === 'deny') held.push('network-denied');
    else gaps.push('network-denied');
    return gaps.length > 0
      ? { grade: 'partial', restrictions: held, gaps }
      : { grade: 'full', restrictions: held };
  } catch (error) {
    return {
      grade: 'unavailable',
      reason: error instanceof Error ? error.message : String(error),
    };
  } finally {
    await rm(probeRoot, { recursive: true, force: true });
  }
}

/**
 * Create a strict read-allowlist command sandbox backed by Linux Bubblewrap or macOS Seatbelt.
 *
 * Uses one shared {@link WorkspacePathPolicy} with fresh per-launch security scans (including
 * hardlink aliases), clean allowlisted environments, and fail-closed refusal when the OS sandbox
 * is unavailable.
 */
export function createCommandSandbox(config: CommandSandboxConfig): AgentCommandSandbox {
  const policy = isWorkspacePathPolicy(config.policy)
    ? config.policy
    : createWorkspacePathPolicy(config.policy);
  const platform = config.platform ?? process.platform;
  const network = config.network ?? 'deny';
  const scratchDir = config.scratchDir ?? defaultSandboxScratchDir(policy.workspace);
  const extraReadOnly = [...(config.readOnlyPaths ?? [])];
  const extraWritable = [...(config.writableDirs ?? [])];
  const extraDenyWrite = [...(config.denyWritePaths ?? [])];

  const buildSpec = async (signal?: AbortSignal): Promise<ProcessSandboxSpec> => {
    if (signal?.aborted) throw abortReason(signal);
    if (platform !== 'linux' && platform !== 'darwin') {
      throw new SandboxError(
        'SANDBOX_UNAVAILABLE',
        `OS command sandbox is not supported on platform "${platform}"`,
      );
    }
    ensureOwnerOnlyScratchDir(scratchDir);
    const extraScanRoots = [
      ...extraWritable,
      ...(platform === 'darwin' && config.homeDir !== undefined ? [config.homeDir] : []),
    ];
    const scan = await policy.scanSecurityPaths({
      ...(signal && { signal }),
      ...(extraScanRoots.length > 0 && { extraRoots: extraScanRoots }),
      ...(extraReadOnly.length > 0 && { extraReadOnlyRoots: extraReadOnly }),
    });
    if (signal?.aborted) throw abortReason(signal);
    const readOnlyPaths = [
      ...new Set(
        [...policy.readOnlyRoots, ...extraReadOnly].filter((p) => existsSync(p)),
      ),
    ];
    const denyWritePaths = [
      ...new Set([
        ...scan.denyWrite,
        ...policy.readOnlyRoots,
        ...extraReadOnly,
        ...extraDenyWrite,
      ]),
    ];
    return {
      profile: 'workspace-strict',
      readPolicy: 'allowlist',
      inMountDenyPolicy: 'mask',
      workspace: policy.workspace,
      privateTmpDir: scratchDir,
      ...(readOnlyPaths.length > 0 && { readOnlyPaths }),
      ...(extraWritable.length > 0 && { writableDirs: extraWritable }),
      ...(scan.denyRead.length > 0 && { denyPaths: [...scan.denyRead] }),
      ...(denyWritePaths.length > 0 && { denyWritePaths }),
      ...(config.homeDir !== undefined && { homeDir: config.homeDir }),
      network,
      ...(config.bwrapExecutable !== undefined && {
        bwrapExecutable: config.bwrapExecutable,
      }),
      ...(config.sandboxExecExecutable !== undefined && {
        sandboxExecExecutable: config.sandboxExecExecutable,
      }),
      ...(config.systemReadOnlyPaths !== undefined && {
        systemReadOnlyPaths: [...config.systemReadOnlyPaths],
      }),
    };
  };

  const wrapCommand = async (
    command: ProcessSandboxCommandSpec,
  ): Promise<ProcessSandboxCommandSpec> => {
    const spec = await buildSpec(command.signal);
    const sandbox = createProcessSandbox(spec, { platform });
    const cleanEnv = buildSandboxedCommandEnv({
      ...config.env,
      source: command.env,
      scratchDir,
    });
    return sandbox.wrapCommand({
      ...command,
      env: cleanEnv,
    });
  };

  return {
    policy,
    scratchDir,
    probe: () =>
      runBehavioralProbe({
        network,
        platform,
        ...(config.bwrapExecutable !== undefined && {
          bwrapExecutable: config.bwrapExecutable,
        }),
        ...(config.sandboxExecExecutable !== undefined && {
          sandboxExecExecutable: config.sandboxExecExecutable,
        }),
        ...(config.systemReadOnlyPaths !== undefined && {
          systemReadOnlyPaths: config.systemReadOnlyPaths,
        }),
      }),
    wrapCommand,
    async prepare(input) {
      const wrapped = await wrapCommand({
        executable: input.executable,
        args: input.args,
        cwd: input.cwd,
        env: input.environment,
      });
      return {
        executable: wrapped.executable,
        args: wrapped.args,
        environment: wrapped.env,
      };
    },
  };
}

/**
 * Probe a sandbox grade using StitchKit's process cache, automatically re-probing whenever
 * the cached verdict lacks a required restriction so transient startup failures recover
 * without restarting the process.
 */
export async function probeCommandSandboxGrade(
  sandbox: AgentProcessSandbox,
  required: readonly AgentSandboxRestriction[],
): Promise<AgentSandboxGrade> {
  const cached = await probeAgentProcessSandbox(sandbox);
  if (missingSandboxRestrictions(cached, required).length === 0) return cached;
  return probeAgentProcessSandbox(sandbox, { refresh: true });
}

/** Human-readable summary of a probed {@link AgentSandboxGrade}. */
export function formatSandboxGrade(grade: AgentSandboxGrade): string {
  if (grade.grade === 'unavailable') return `sandbox unavailable: ${grade.reason}`;
  if (grade.grade === 'full') return 'sandbox enforces all declared restrictions';
  return `sandbox partial, missing: ${grade.gaps.join(', ')}`;
}
