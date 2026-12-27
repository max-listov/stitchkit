/**
 * A service that systemd keeps running, for the machine or for one user: one call installs it, one
 * restarts it, one stops it, one reads it and one removes it. The same calls as `createMacosService`.
 */
import { mkdir, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { assertTimerMs } from '../internal/deadline';
import { SERVICE_PROGRAMS_VARIABLE } from '../process/service-helper';
import { createServiceChange } from './service-change';
import { serviceProgramsIn } from './service-programs';
import { createServiceReadiness } from './service-readiness';
import { createHomeCheck } from './systemd-home';
import {
  createDefaultSystemdHostAdapter,
  SYSTEMCTL_PATH,
  systemdMainPid,
  systemdScopeArgs,
} from './systemd-inspect';
import { runsWhatStands, shareGroup } from './systemd-process';
import { renderSystemdServiceUnit } from './systemd-render';
import { SystemdUnitError } from './systemd-render-shared';
import type {
  SystemdService,
  SystemdServiceOptions,
  SystemdServiceStatus,
} from './systemd-service-contract';
import { readSystemdStanding, type SystemdStanding } from './systemd-standing';
import { runSystemctlChecked } from './systemd-unit-ops';
import { createSystemdWayBack } from './systemd-way-back';

const DEFAULT_READY_TIMEOUT_MS = 90_000;
const STOP_TIMEOUT_SECONDS = 25;
const RESTART_SECONDS = 5;

const invalid = (message: string, cause?: unknown) =>
  new SystemdUnitError('INVALID_CONFIG', message, { cause });

function parseLastExit(stdout: string): string | null {
  const said = (property: string) =>
    new RegExp(`^${property}=(.*)$`, 'm').exec(stdout)?.[1];
  const result = said('Result');
  return !result || result === 'success' ? null : `${result} ${said('ExecMainStatus')}`;
}

/** Describes a service; nothing happens until one of its calls. */
export function createSystemdService(options: SystemdServiceOptions): SystemdService {
  const { name, processes, program } = options;
  if (!isAbsolute(program.path)) throw invalid('program.path must be absolute');
  const home = options.homeDirectory ?? homedir();
  const named = join(dirname(program.path), `${name}.programs`);
  const programs =
    processes && serviceProgramsIn({ directory: named, invalid, processes });
  const command = [program.path, ...(program.args ?? [])] as const;
  const adapter = options.adapter ?? createDefaultSystemdHostAdapter();
  const scope = options.scope ?? (process.geteuid?.() === 0 ? 'system' : 'user');
  const unitName = `${name}.service`;
  const unitPath =
    scope === 'system'
      ? join('/etc/systemd/system', unitName)
      : join(home, '.config/systemd/user', unitName);
  const readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  assertTimerMs('createSystemdService readyTimeoutMs', readyTimeoutMs);
  const content = renderSystemdServiceUnit({
    ...{ type: 'exec', restart: 'always', restartSec: RESTART_SECONDS },
    ...{ startLimitIntervalSec: 0, timeoutStopSec: STOP_TIMEOUT_SECONDS },
    wantedBy: [scope === 'system' ? 'multi-user.target' : 'default.target'],
    ...options.unit,
    scope,
    execStart: [programs?.service ?? program.path, ...(program.args ?? [])],
    ...(programs && {
      environment: {
        ...options.unit.environment,
        [SERVICE_PROGRAMS_VARIABLE]: programs.prefix,
      },
    }),
  });
  const logCommand = `journalctl ${scope === 'user' ? '--user ' : ''}-u ${unitName}`;
  const unit = { unitName, unitPath, scope, adapter };
  const change = createServiceChange({ adapter, definitionPath: unitPath });
  const systemctl = (...args: string[]) => runSystemctlChecked(adapter, scope, args);
  const inspect = async () => ({ pid: await systemdMainPid(unit) });

  const { backAgain, isHealthy, waitUntilReady } = createServiceReadiness({
    ...{ inspect, readyTimeoutMs, ready: options.ready },
    owns: async ({ pid: started }, pid) =>
      started !== null && (started === pid || shareGroup(started, pid)),
    notReady: (why, cause) =>
      new SystemdUnitError(
        'NOT_READY',
        `The service ${name} started but is not ready: ${why}. Its log: ${logCommand}`,
        { cause },
      ),
  });

  const { replace, replaceStopped, withWayBack } = createSystemdWayBack({
    ...{ backAgain, change, inspect, logCommand, name, programs, unit },
    waitUntilReady,
    program: program.path,
  });

  const { assertOwnHome, hasNothingHere } = createHomeCheck({
    ...{ adapter, home, name, scope, unitPath, isTold: options.adapter !== undefined },
  });

  async function own(mayAsk = false) {
    assertOwnHome();
    return readSystemdStanding({
      ...{ name, unit, content, mayAsk, command, home, named },
      movedFrom: options.movedFrom,
    });
  }

  /** Also those of an earlier version that had names, when this one has none. */
  const removeNames = () => rm(named, { recursive: true, force: true });

  /** Whether systemd has the unit as it is described here. */
  const isDescribed = ({ check }: SystemdStanding) =>
    check.status === 'matches' && !check.needsReload;

  /** Whether somebody stopped it: and no installation was cut off. */
  const isStopped = async ({ standing, stopped }: SystemdStanding) =>
    standing !== undefined && stopped && !(await change.isCutOff());

  /** Whether it answers as this build, from the unit and the file that stand now. */
  const runsAsDescribed = async (found: SystemdStanding) =>
    found.running &&
    isDescribed(found) &&
    found.check.unitFileState === 'enabled' &&
    (await (adapter.runsWhatStands ?? runsWhatStands)(
      found.check.mainPid ?? 0,
      programs && program.path,
    )) &&
    (await isHealthy());

  /** The same for a service that has to be there. */
  async function installed() {
    const { standing, ...found } = await own();
    if (standing === undefined)
      throw new SystemdUnitError(
        'NOT_INSTALLED',
        `The service ${name} is not installed: there is no ${unitPath}`,
      );
    return { ...found, standing };
  }

  async function status(): Promise<SystemdServiceStatus> {
    if (await hasNothingHere())
      return {
        ...{
          installed: false,
          running: false,
          stopped: false,
          pid: null,
          lastExit: null,
        },
        ...{ startsAtBoot: false, unfinished: false, unitPath, logCommand },
      };
    const found = await own();
    const { check, lingers, running, standing } = found;
    const { stdout } = await adapter.runCommand(
      SYSTEMCTL_PATH,
      systemdScopeArgs(scope, [
        ...['show', '--no-pager', '--property=Result,ExecMainStatus', '--', unitName],
      ]),
    );
    const stopped = await isStopped(found);
    return {
      ...{ installed: standing !== undefined, running, stopped, unitPath, logCommand },
      pid: running ? check.mainPid : null,
      lastExit: parseLastExit(stdout),
      startsAtBoot: lingers && check.unitFileState === 'enabled',
      unfinished: !running && (await change.isCutOff()),
    };
  }

  return {
    status,
    async isCurrent() {
      if (await hasNothingHere()) return false;
      const found = await own();
      // The next helper starts from its own name, which is not the file that runs now.
      if (programs && !(await programs.areOf(program.path))) return false;
      return runsAsDescribed(found);
    },

    async install({ force = false, keepStopped = false } = {}) {
      const found = await own(true);
      const staysStopped = keepStopped && (await isStopped(found));
      const action = await withWayBack(
        found,
        program.install ? [program.path] : [],
        async (kept) => {
          const placed = await program.install?.(program.path);
          const isPlaced = placed === undefined || placed.state === 'current';
          const isNamed = (await programs?.place(program.path))?.state !== 'changed';
          const isUntouched = !force && isPlaced && isNamed && !(await change.isCutOff());
          const isRight = staysStopped
            ? isDescribed(found)
            : await runsAsDescribed(found);
          if (isUntouched && isRight) return 'unchanged';
          // A user who never had a service has no directory for them.
          await mkdir(dirname(unitPath), { recursive: true });
          await (staysStopped ? replaceStopped : replace)(content, found, kept);
          await (programs ? programs.removeOthers() : removeNames());
          return found.standing === undefined ? 'installed' : 'updated';
        },
      );
      return { action, ...(await status()) };
    },

    async restart() {
      const found = await installed();
      await withWayBack(found, [], async (kept) => {
        await programs?.place(program.path);
        await replace(found.standing, found, kept);
      });
      return status();
    },

    async stop() {
      await installed();
      await systemctl('stop', '--', unitName);
      await change.forget();
      return status();
    },

    async owns(pid) {
      if (await hasNothingHere()) return false;
      const { check } = await own();
      const { mainPid } = check;
      return mainPid !== null && (mainPid === pid || shareGroup(mainPid, pid));
    },

    async uninstall() {
      if (await hasNothingHere()) return false;
      if ((await own()).standing === undefined) return false;
      await systemctl('disable', '--now', '--', unitName);
      await adapter.removeFile(unitPath);
      await systemctl('daemon-reload');
      await removeNames();
      await change.forget();
      return true;
    },
  };
}
