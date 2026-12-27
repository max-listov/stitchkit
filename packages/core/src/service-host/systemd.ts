import { messageOf } from '../internal/error-message';
import { computeSha256Hex } from './artifact-manifest';
import {
  assertValidSystemdUnitName,
  checkSystemdUnit,
  createDefaultSystemdHostAdapter,
  DEFAULT_SYSTEMD_UNIT_MODE,
  resolveUnitSearchDirs,
  type SystemdHostAdapter,
  systemdMainPid,
  systemdUnitActive,
} from './systemd-inspect';
import {
  type EnablementLinks,
  enablementNamesOf,
  readEnablementLinks,
} from './systemd-links';
import { type SystemdScope, SystemdUnitError } from './systemd-render-shared';
import {
  assertNoForeignUnit,
  assertOwnedRegularPath,
  restartSystemdUnit,
  restoreUnitEnablement,
  runSystemctlChecked,
} from './systemd-unit-ops';

const DEFAULT_STABILITY_MS = 5_000;
const DEFAULT_POLL_INTERVAL_MS = 250;
const DEFAULT_STARTUP_TIMEOUT_MS = 10_000;
const MAX_WAIT_MS = 300_000;

/** Options for {@link installAndStartSystemdUnit} and {@link reloadSystemdUnit}. */
export interface ApplySystemdUnitOptions {
  /** Unit name such as `example.service`. */
  unitName: string;
  /** Destination path for the `.service` unit file. */
  unitPath: string;
  /** Rendered `.service` content to install. */
  content: string;
  /** Systemd manager scope (`'system'` or `'user'`). */
  scope: SystemdScope;
  /** File mode applied atomically to the unit file (default: `0o644`). */
  mode?: number;
  /**
   * Whether to run `systemctl enable` before restarting. A rollback puts the enablement
   * back — `disable` for a unit that was `disabled` or `static`, `reenable` from the restored
   * bytes for one `enabled` under another `[Install]` section — and answers `rolledBack: true`
   * only when `is-enabled` then reads the state found before the apply.
   */
  enable?: boolean;
  /** Duration the new MainPID must stay active unchanged (default: 5,000 ms; 0 skips wait). */
  stabilityMs?: number;
  /** Polling interval during startup and stability checks (default: 250 ms). */
  pollIntervalMs?: number;
  /** Maximum time to wait for the unit to become active with a MainPID (default: 10,000 ms). */
  startupTimeoutMs?: number;
  /** Additional directories to scan for foreign `<unitName>.d/*.conf` drop-ins. */
  unitSearchDirs?: readonly string[];
  /** Accept what the owner of the machine set beside the unit, as {@link checkSystemdUnit} does. */
  acceptDropIns?: boolean;
  /** Custom host adapter; defaults to the real Linux systemd adapter. */
  adapter?: SystemdHostAdapter;
}

/** Result returned when {@link installAndStartSystemdUnit} or {@link reloadSystemdUnit} succeeds. */
export interface SystemdApplyResult {
  unitName: string;
  digest: string;
  mainPid: number;
  stableForMs: number;
}

function assertSystemdWaitMs(name: string, value: number, allowZero: boolean): void {
  const min = allowZero ? 0 : 1;
  if (!Number.isSafeInteger(value) || value < min || value > MAX_WAIT_MS) {
    throw new SystemdUnitError(
      'INVALID_CONFIG',
      `Invalid ${name}: expected integer in [${min}, ${MAX_WAIT_MS}], got ${value}`,
    );
  }
}

async function waitForStableSystemdUnit(
  unitName: string,
  scope: SystemdScope,
  adapter: SystemdHostAdapter,
  startupTimeoutMs: number,
  stabilityMs: number,
  pollIntervalMs: number,
): Promise<{ mainPid: number; stableForMs: number }> {
  const startDeadline = adapter.now() + startupTimeoutMs;
  let candidatePid: number | null = null;

  for (;;) {
    const active = await systemdUnitActive({ unitName, scope, adapter });
    const pid = active ? await systemdMainPid({ unitName, scope, adapter }) : null;
    if (active && pid !== null) {
      candidatePid = pid;
      break;
    }
    if (adapter.now() >= startDeadline) {
      throw new SystemdUnitError(
        'START_TIMEOUT',
        `Systemd unit ${unitName} did not reach active state with MainPID within ${startupTimeoutMs}ms`,
      );
    }
    await adapter.sleep(
      Math.min(pollIntervalMs, Math.max(1, startDeadline - adapter.now())),
    );
  }

  const stableSince = adapter.now();
  const stableDeadline = stableSince + stabilityMs;
  while (adapter.now() < stableDeadline) {
    await adapter.sleep(
      Math.min(pollIntervalMs, Math.max(1, stableDeadline - adapter.now())),
    );
    const active = await systemdUnitActive({ unitName, scope, adapter });
    const pid = active ? await systemdMainPid({ unitName, scope, adapter }) : null;
    if (!active || pid !== candidatePid) {
      throw new SystemdUnitError(
        'UNSTABLE_CANDIDATE',
        `Systemd unit ${unitName} lost stability during ${stabilityMs}ms window (expected PID ${candidatePid}, observed ${pid ?? 'none'})`,
      );
    }
  }

  return { mainPid: candidatePid, stableForMs: adapter.now() - stableSince };
}

const ONESHOT_TYPE = /^[ \t]*Type[ \t]*=[ \t]*oneshot[ \t]*$/m;

/** What a failed apply found before it changed anything, and what it went on to change. */
interface SystemdRollbackPoint {
  mode: number;
  previousBytes: Uint8Array | null;
  wasActive: boolean;
  previousUnitFileState: string | null;
  /** The directories the unit's enable links live in, and those links before the apply. */
  linkDirs: readonly string[];
  linkNames: ReadonlySet<string>;
  linksBefore: EnablementLinks;
  didEnable: boolean;
  didRestart: boolean;
}

/**
 * Put back the unit file and the state an apply changed. Every step is a checked command, so
 * a step that fails throws and the caller does not answer `rolledBack: true`.
 */
async function restorePreviousUnit(
  adapter: SystemdHostAdapter,
  options: ApplySystemdUnitOptions,
  point: SystemdRollbackPoint,
): Promise<void> {
  const { scope, unitName, unitPath } = options;
  const enablementPoint = {
    scope,
    unitName,
    previousBytes: point.previousBytes,
    previousUnitFileState: point.previousUnitFileState,
    linkDirs: point.linkDirs,
    linkNames: point.linkNames,
    linksBefore: point.linksBefore,
  };
  if (point.previousBytes === null) {
    if (point.didRestart)
      await runSystemctlChecked(adapter, scope, ['stop', '--', unitName]);
    if (point.didEnable) await restoreUnitEnablement(adapter, enablementPoint);
    await adapter.removeFile(unitPath);
    await runSystemctlChecked(adapter, scope, ['daemon-reload']);
    return;
  }
  // The bytes as they were read, not a decoded copy, and the state the unit was in.
  await adapter.writeFileAtomic(unitPath, point.previousBytes, { mode: point.mode });
  await runSystemctlChecked(adapter, scope, ['daemon-reload']);
  if (point.didRestart) {
    await runSystemctlChecked(adapter, scope, [
      point.wasActive ? 'restart' : 'stop',
      '--',
      unitName,
    ]);
  }
  if (point.didEnable) await restoreUnitEnablement(adapter, enablementPoint);
}

/** What an apply does besides what its caller asked for. */
interface SystemdApplyWay {
  /** Whether it enables the unit where the options do not say. */
  readonly enable: boolean;
  /** Puts back what the unit from before starts, ahead of the unit itself. */
  readonly beforeRestore?: (() => Promise<void>) | undefined;
  /** The unit is the one to go back to: when it does not run, it is still the one that stays. */
  readonly stays?: boolean;
}

export async function applySystemdUnit(
  options: ApplySystemdUnitOptions,
  { enable: defaultEnable, beforeRestore, stays = false }: SystemdApplyWay,
): Promise<SystemdApplyResult> {
  assertValidSystemdUnitName(options.unitName);
  const stabilityMs = options.stabilityMs ?? DEFAULT_STABILITY_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  assertSystemdWaitMs('stabilityMs', stabilityMs, true);
  assertSystemdWaitMs('pollIntervalMs', pollIntervalMs, false);
  assertSystemdWaitMs('startupTimeoutMs', startupTimeoutMs, false);

  const adapter = options.adapter ?? createDefaultSystemdHostAdapter();
  const preCheck = await checkSystemdUnit({
    unitName: options.unitName,
    unitPath: options.unitPath,
    expectedContent: options.content,
    scope: options.scope,
    ...(options.unitSearchDirs ? { unitSearchDirs: options.unitSearchDirs } : {}),
    acceptDropIns: options.acceptDropIns ?? false,
    adapter,
  });
  assertNoForeignUnit(options.unitName, options.unitPath, preCheck);
  // The stability wait needs a main process that stays; a oneshot unit exits by design.
  if (ONESHOT_TYPE.test(options.content)) {
    throw new SystemdUnitError(
      'UNSUPPORTED_UNIT_TYPE',
      `Refusing to apply ${options.unitName}: Type=oneshot has no main process to hold stable`,
      { rolledBack: false },
    );
  }

  // A link at the path names a file somebody else owns: we write our own file or none.
  const standing = await adapter.inspectPath(options.unitPath);
  assertOwnedRegularPath(options.unitName, options.unitPath, standing);
  const previousBytes = await adapter.readFile(options.unitPath);
  const wasActive = preCheck.activeState === 'active';
  const mode = options.mode ?? DEFAULT_SYSTEMD_UNIT_MODE;
  const enable = options.enable ?? defaultEnable;
  // What a rollback compares against: the enable links of the unit and its `Also=` units now.
  const linkNames = enablementNamesOf(options.unitName, options.unitPath, [
    options.content,
    ...(previousBytes === null ? [] : [new TextDecoder().decode(previousBytes)]),
  ]);
  const linkDirs = enable
    ? await resolveUnitSearchDirs(
        options.unitPath,
        options.scope,
        options.unitSearchDirs,
        adapter,
      )
    : [];
  const linksBefore = enable
    ? await readEnablementLinks(adapter, linkDirs, linkNames)
    : new Map<string, string>();
  await adapter.writeFileAtomic(options.unitPath, options.content, { mode });

  let didEnable = false;
  let didRestart = false;
  try {
    await runSystemctlChecked(adapter, options.scope, ['daemon-reload']);
    // Only now does systemd say which file it loaded for this name. A unit of the same name
    // earlier on its search path shadows the one just written.
    const loaded = await checkSystemdUnit({
      unitName: options.unitName,
      unitPath: options.unitPath,
      expectedContent: options.content,
      scope: options.scope,
      ...(options.unitSearchDirs ? { unitSearchDirs: options.unitSearchDirs } : {}),
      acceptDropIns: options.acceptDropIns ?? false,
      adapter,
    });
    if (loaded.status !== 'matches') {
      throw new SystemdUnitError(
        'FOREIGN_FRAGMENT',
        `systemd did not load ${options.unitPath} for ${options.unitName} (${loaded.status}, LoadState=${loaded.loadState ?? 'unknown'}, FragmentPath=${loaded.fragmentPath ?? 'none'})`,
      );
    }
    if (enable) {
      // Set before the command: an `enable` that answers an error may still have linked.
      didEnable = true;
      await runSystemctlChecked(adapter, options.scope, [
        'enable',
        '--',
        options.unitName,
      ]);
    }
    didRestart = true;
    await restartSystemdUnit(adapter, options.scope, options.unitName);
    const settled = await waitForStableSystemdUnit(
      options.unitName,
      options.scope,
      adapter,
      startupTimeoutMs,
      stabilityMs,
      pollIntervalMs,
    );
    return {
      unitName: options.unitName,
      digest: computeSha256Hex(options.content),
      mainPid: settled.mainPid,
      stableForMs: settled.stableForMs,
    };
  } catch (cause) {
    if (stays) throw cause;
    let rolledBack = false;
    let rollbackError: unknown;
    try {
      await beforeRestore?.();
      await restorePreviousUnit(adapter, options, {
        // The file put back keeps the mode it had, not the candidate's.
        mode: standing.kind === 'file' ? standing.mode : mode,
        previousBytes,
        wasActive,
        previousUnitFileState: preCheck.unitFileState,
        linkDirs,
        linkNames,
        linksBefore,
        didEnable,
        didRestart,
      });
      rolledBack = true;
    } catch (rbError) {
      rollbackError = rbError;
    }
    const code = cause instanceof SystemdUnitError ? cause.code : 'COMMAND_FAILED';
    const baseMessage = messageOf(cause);
    const message =
      !rolledBack && rollbackError !== undefined
        ? `${baseMessage}; rollback also failed: ${messageOf(rollbackError)}`
        : baseMessage;
    throw new SystemdUnitError(code, message, { cause, rolledBack, rollbackError });
  }
}

/**
 * Install, enable (by default), start, and stability-verify a systemd unit,
 * automatically rolling back to the prior unit file if activation or stability fails.
 */
export function installAndStartSystemdUnit(
  options: ApplySystemdUnitOptions,
): Promise<SystemdApplyResult> {
  return applySystemdUnit(options, { enable: true });
}

/**
 * Atomically update a systemd unit, daemon-reload, restart, and verify stability,
 * automatically rolling back to the previous unit file on failure.
 */
export function reloadSystemdUnit(
  options: ApplySystemdUnitOptions,
): Promise<SystemdApplyResult> {
  return applySystemdUnit(options, { enable: false });
}
