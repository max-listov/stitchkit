import {
  isNonNegativeSafeInteger,
  isPositiveSafeInteger,
} from '../internal/positive-integer';
import {
  createDefaultLaunchdHostAdapter,
  LAUNCHCTL_PATH,
  type LaunchdHostAdapter,
} from './launchd-plist';
import { LaunchdJobError } from './launchd-render';

const MAX_WAIT_MS = 300_000;
const DEFAULT_DOMAIN_PROBE_TIMEOUT_MS = 10_000;

const LAUNCHD_STARTING_STATES: ReadonlySet<string> = new Set([
  'spawning',
  'xpcproxy',
  'spawn scheduled',
]);

/**
 * Valid `launchctl` target domain string: `'system'` (LaunchDaemons / root),
 * `'gui/<uid>'` (logged-in GUI session), or `'user/<uid>'` (headless/SSH user session).
 */
export type LaunchdDomain = 'system' | `gui/${number}` | `user/${number}`;

/**
 * Domain target accepted by launchd job helpers: an explicit {@link LaunchdDomain}
 * or `'auto'` to resolve via {@link resolveLaunchdDomain}.
 */
export type LaunchdDomainTarget = LaunchdDomain | 'auto';

/** Options for {@link resolveLaunchdDomain}. */
export interface ResolveLaunchdDomainOptions {
  /** Numeric POSIX UID (`0` resolves directly to `'system'`). */
  uid: number;
  /** Timeout in milliseconds for the `launchctl print gui/<uid>` probe (default: 10,000 ms). */
  timeoutMs?: number;
  /** Custom host adapter; defaults to the real macOS `launchctl` adapter. */
  adapter?: LaunchdHostAdapter;
}

/** Parsed status of a job reported by `launchctl print <domain>/<label>`. */
export interface LaunchdJobInspection {
  loaded: boolean;
  state: string | null;
  /** Launchd's own verdict on job spawning (e.g. `'spawn failed'`), when present. */
  jobState: string | null;
  program: string | null;
  workingDirectory: string | null;
  /** Top-level `arguments = { ... }` entries reported by `launchctl print`. */
  arguments: string[];
  pid: number | null;
  /** Non-negative `runs = <count>` invocation counter reported by `launchctl print`. */
  runs: number | null;
  path: string | null;
  /** Numeric exit code parsed from `last exit code` (including `'78: EX_CONFIG'` → `78`). */
  lastExitCode: number | null;
  /** Unparsed top-level `last exit code` value (e.g. `'78: EX_CONFIG'`, `'(never exited)'`). */
  lastExitCodeRaw: string | null;
  /** Top-level `last terminating signal` value (e.g. `'Killed: 9'`, `'Terminated: 15'`). */
  lastTerminatingSignal: string | null;
  /** Top-level `properties` line (e.g. `'runatload | inferred program'`, `'needs LWCR update'`). */
  properties: string | null;
}

/**
 * Return `true` when `state` is a transitional startup state reported by
 * `launchctl print` immediately after `bootstrap` or `kickstart -k` before the
 * target process reaches `state = running` (`'spawning'`, `'xpcproxy'`, or
 * `'spawn scheduled'`).
 */
export function isLaunchdStartingState(state: string | null | undefined): boolean {
  return typeof state === 'string' && LAUNCHD_STARTING_STATES.has(state);
}

/** Empty inspection snapshot returned when `launchctl print` exits 113 (service not loaded). */
export function unloadedLaunchdJobInspection(): LaunchdJobInspection {
  return {
    loaded: false,
    state: null,
    jobState: null,
    program: null,
    workingDirectory: null,
    arguments: [],
    pid: null,
    runs: null,
    path: null,
    lastExitCode: null,
    lastExitCodeRaw: null,
    lastTerminatingSignal: null,
    properties: null,
  };
}

/** Validate a launchd wait/timeout duration in milliseconds against `[min, MAX_WAIT_MS]`. */
export function assertLaunchdWaitMs(
  name: string,
  value: number,
  allowZero: boolean,
): void {
  const min = allowZero ? 0 : 1;
  if (!Number.isSafeInteger(value) || value < min || value > MAX_WAIT_MS) {
    throw new LaunchdJobError(
      'INVALID_CONFIG',
      `Invalid ${name}: expected integer in [${min}, ${MAX_WAIT_MS}], got ${value}`,
    );
  }
}

/** Validate a LaunchAgent / LaunchDaemon label string. */
export function assertValidLaunchdLabel(label: string): void {
  if (
    label.length === 0 ||
    label.includes('/') ||
    label.includes('\\') ||
    label.includes('\0') ||
    /\s/.test(label)
  ) {
    throw new LaunchdJobError(
      'INVALID_CONFIG',
      `Invalid launchd label: ${JSON.stringify(label)}`,
    );
  }
}

function parseExplicitLaunchdDomain(
  domain: string,
): { domain: LaunchdDomain; uid?: number } | null {
  if (domain === 'system') return { domain: 'system' };
  const match = /^(gui|user)\/(0|[1-9]\d*)$/.exec(domain);
  if (match === null) return null;
  const kind = match[1];
  const uid = Number(match[2]);
  if (!isNonNegativeSafeInteger(uid)) return null;
  if (kind === 'gui') return { domain: `gui/${uid}`, uid };
  if (kind === 'user') return { domain: `user/${uid}`, uid };
  return null;
}

/**
 * Validate `(uid, domain)` synchronously before running any host command, returning
 * either an already-concrete domain or `autoUid` when `domain === 'auto'` requires probing.
 */
export function assertValidLaunchdDomainOptions(
  uid: number | undefined,
  domain: LaunchdDomainTarget | undefined,
): { resolved: LaunchdDomain } | { autoUid: number } {
  if (uid !== undefined && !isNonNegativeSafeInteger(uid)) {
    throw new LaunchdJobError('INVALID_CONFIG', `Invalid launchd uid: ${uid}`);
  }
  if (domain === undefined) {
    if (uid === undefined) {
      throw new LaunchdJobError(
        'INVALID_CONFIG',
        'Either uid or an explicit launchd domain must be provided',
      );
    }
    return { resolved: uid === 0 ? 'system' : `gui/${uid}` };
  }
  if (domain === 'auto') {
    if (uid === undefined) {
      throw new LaunchdJobError('INVALID_CONFIG', "Launchd domain 'auto' requires uid");
    }
    if (uid === 0) return { resolved: 'system' };
    return { autoUid: uid };
  }
  const parsed = parseExplicitLaunchdDomain(domain);
  if (parsed === null) {
    throw new LaunchdJobError(
      'INVALID_CONFIG',
      `Invalid launchd domain: ${JSON.stringify(domain)}; expected 'system', 'gui/<uid>', 'user/<uid>', or 'auto'`,
    );
  }
  if (parsed.uid !== undefined && uid !== undefined && parsed.uid !== uid) {
    throw new LaunchdJobError(
      'INVALID_CONFIG',
      `Launchd domain ${parsed.domain} does not match uid ${uid}`,
    );
  }
  return { resolved: parsed.domain };
}

/**
 * Resolve the active macOS `launchd` domain for `uid`:
 * `'system'` for root (`uid === 0`), `'gui/<uid>'` when a GUI login session responds to
 * `launchctl print gui/<uid>`, and `'user/<uid>'` otherwise (headless / SSH sessions).
 */
export async function resolveLaunchdDomain(
  options: ResolveLaunchdDomainOptions,
): Promise<LaunchdDomain> {
  if (!isNonNegativeSafeInteger(options.uid)) {
    throw new LaunchdJobError('INVALID_CONFIG', `Invalid launchd uid: ${options.uid}`);
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_DOMAIN_PROBE_TIMEOUT_MS;
  assertLaunchdWaitMs('timeoutMs', timeoutMs, false);
  if (options.uid === 0) return 'system';
  const adapter = options.adapter ?? createDefaultLaunchdHostAdapter();
  const guiDomain: LaunchdDomain = `gui/${options.uid}`;
  const probe = await adapter.runCommand(LAUNCHCTL_PATH, ['print', guiDomain], {
    timeoutMs,
  });
  return probe.exitCode === 0 ? guiDomain : `user/${options.uid}`;
}

/** Validate `label` and `(uid, domain)` and resolve the concrete `domain` + `service` target. */
export async function resolveLaunchdTarget(
  label: string,
  uid: number | undefined,
  domain: LaunchdDomainTarget | undefined,
  adapter: LaunchdHostAdapter,
): Promise<{ domain: LaunchdDomain; service: string }> {
  assertValidLaunchdLabel(label);
  const checked = assertValidLaunchdDomainOptions(uid, domain);
  const resolvedDomain =
    'resolved' in checked
      ? checked.resolved
      : await resolveLaunchdDomain({ uid: checked.autoUid, adapter });
  return { domain: resolvedDomain, service: `${resolvedDomain}/${label}` };
}

function parseNumericLastExitCode(value: string): number | null {
  const match = /^(-?\d+)(?:\s*:|$)/.exec(value);
  if (match?.[1] === undefined) return null;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/**
 * Parse the stdout of `launchctl print <domain>/<label>`, matching only single-tab
 * top-level job properties (`state`, `job state`, `program`, `working directory`,
 * `arguments`, `pid`, `runs`, `path`, `last exit code`, `last terminating signal`,
 * `properties`) so values inside nested dictionaries (`environment`, `resource coalition`,
 * `jetsam coalition`) containing `{` or `}` cannot corrupt the parser.
 *
 * A value with a line break can still forge a property inside a block, so each property
 * keeps the value on its own side of the environment blocks: launchd prints `state`,
 * `job state`, `path`, `program`, `arguments` and `working directory` above them (the
 * first value/block wins) and `runs`, `pid`, `last exit code`, `last terminating signal`
 * and `properties` below them (the last value wins).
 */
export function parseLaunchctlPrint(stdout: string): LaunchdJobInspection {
  let inJob = false;
  let inNestedBlock = false;
  let inArgumentsBlock = false;
  let seenArguments = false;
  let state: string | null = null;
  let jobState: string | null = null;
  let program: string | null = null;
  let workingDirectory: string | null = null;
  const args: string[] = [];
  let pid: number | null = null;
  let runs: number | null = null;
  let path: string | null = null;
  let lastExitCode: number | null = null;
  let lastExitCodeRaw: string | null = null;
  let lastTerminatingSignal: string | null = null;
  let properties: string | null = null;

  for (const rawLine of stdout.split('\n')) {
    const lineNoCr = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (inNestedBlock && inArgumentsBlock) {
      if (lineNoCr.trimEnd() === '\t}') {
        inNestedBlock = false;
        inArgumentsBlock = false;
      } else if (lineNoCr.startsWith('\t\t')) {
        args.push(lineNoCr.slice(2));
      }
      continue;
    }

    const line = lineNoCr.trimEnd();
    if (line.length === 0) continue;

    if (!inJob) {
      if (!line.startsWith('\t') && line.endsWith('{')) {
        inJob = true;
      }
      continue;
    }

    if (inNestedBlock) {
      if (line === '\t}') inNestedBlock = false;
      continue;
    }

    if (line === '}') {
      inJob = false;
      continue;
    }

    if (!line.startsWith('\t') || line.startsWith('\t\t')) continue;

    const body = line.slice(1);
    if (body.endsWith('{')) {
      inNestedBlock = true;
      if (!seenArguments && /^arguments\s*=\s*\{$/.test(body.trim())) {
        seenArguments = true;
        inArgumentsBlock = true;
      }
      continue;
    }

    const eq = body.indexOf(' = ');
    if (eq <= 0) continue;
    const key = body.slice(0, eq).trim();
    const value = body.slice(eq + 3).trim();
    if (value.length === 0) continue;

    if (key === 'state') state ??= value;
    else if (key === 'job state') jobState ??= value;
    else if (key === 'program') program ??= value;
    else if (key === 'working directory') workingDirectory ??= value;
    else if (key === 'path') path ??= value;
    else if (key === 'pid' && /^\d+$/.test(value)) {
      const parsedPid = Number(value);
      if (isPositiveSafeInteger(parsedPid)) pid = parsedPid;
    } else if (key === 'runs' && /^\d+$/.test(value)) {
      const parsedRuns = Number(value);
      if (isNonNegativeSafeInteger(parsedRuns)) runs = parsedRuns;
    } else if (key === 'last exit code') {
      lastExitCodeRaw = value;
      lastExitCode = parseNumericLastExitCode(value);
    } else if (key === 'last terminating signal') {
      lastTerminatingSignal = value;
    } else if (key === 'properties') {
      properties = value;
    }
  }

  return {
    loaded: true,
    state,
    jobState,
    program,
    workingDirectory,
    arguments: args,
    pid,
    runs,
    path,
    lastExitCode,
    lastExitCodeRaw,
    lastTerminatingSignal,
    properties,
  };
}
