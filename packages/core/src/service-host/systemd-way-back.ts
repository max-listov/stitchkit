/** Starts another build of a systemd service, and brings the one before back when that does not answer. */
import { messageOf } from '../internal/error-message';
import { type KeptFiles, keepFiles } from './kept-files';
import type { createServiceChange } from './service-change';
import type { ServicePrograms } from './service-programs';
import { applySystemdUnit } from './systemd';
import type { SystemdHostAdapter } from './systemd-inspect';
import { type SystemdScope, SystemdUnitError } from './systemd-render-shared';
import type { SystemdStanding } from './systemd-standing';
import { runSystemctlChecked } from './systemd-unit-ops';

const START_TIMEOUT_MS = 15_000;
const STABLE_MS = 2_000;
/** What an apply says of a program that does not stay. */
const ENDED_AT_ONCE = new Set<string>(['START_TIMEOUT', 'UNSTABLE_CANDIDATE']);

/** How the way back ended, for the error that made it necessary. */
const outcomeOf = (wayBack: Promise<string>) =>
  wayBack.then(
    (words) => ({ rolledBack: true, words }),
    (rollbackError: unknown) => {
      const isThere =
        rollbackError instanceof SystemdUnitError && rollbackError.code === 'NOT_READY';
      return {
        ...{ rolledBack: isThere, rollbackError },
        words: isThere
          ? `The earlier unit is in its place again and does not run yet: ${messageOf(rollbackError)}`
          : `The earlier service could not be put back: ${messageOf(rollbackError)}`,
      };
    },
  );

export function createSystemdWayBack({
  backAgain,
  change,
  inspect,
  logCommand,
  name,
  program,
  programs,
  unit,
  waitUntilReady,
}: {
  /** Waits until the service from before answers, and says how that went. */
  readonly backAgain: () => Promise<string>;
  readonly change: ReturnType<typeof createServiceChange>;
  readonly inspect: () => Promise<{ readonly pid: number | null }>;
  readonly logCommand: string;
  readonly name: string;
  /** Where the program of the service stands. */
  readonly program: string;
  readonly programs: ServicePrograms | undefined;
  readonly unit: {
    readonly unitName: string;
    readonly unitPath: string;
    readonly scope: SystemdScope;
    readonly adapter: SystemdHostAdapter;
  };
  readonly waitUntilReady: () => Promise<unknown>;
}) {
  const { adapter, scope, unitName, unitPath } = unit;

  async function apply(
    definition: string,
    way: { readonly beforeRestore?: KeptFiles['restore']; readonly stays?: boolean },
  ): Promise<void> {
    try {
      const waits = { startupTimeoutMs: START_TIMEOUT_MS, stabilityMs: STABLE_MS };
      const wanted = { ...unit, ...waits, content: definition, acceptDropIns: true };
      await applySystemdUnit(wanted, { enable: true, ...way });
    } catch (cause) {
      if (!(cause instanceof SystemdUnitError) || !ENDED_AT_ONCE.has(cause.code))
        throw cause;
      const { rolledBack, rollbackError } = cause;
      throw new SystemdUnitError(
        'NOT_READY',
        `The service ${name} does not stay running: ${messageOf(cause)}. Its log: ${logCommand}`,
        { cause, rolledBack, rollbackError },
      );
    }
  }

  /**
   * Puts the program and the unit from before in their place, running or stopped as they were. What
   * that unit starts may come back later than the unit, from whoever replaced it, so the unit stays
   * also when it does not run yet, and systemd goes on starting it as it says. Answers with what to
   * say of it.
   */
  async function goBack(
    before: string,
    wasUp: boolean,
    kept: KeptFiles | undefined,
  ): Promise<string> {
    await kept?.restore();
    if (wasUp) {
      await apply(before, { stays: true });
      return backAgain();
    }
    await runSystemctlChecked(adapter, scope, ['stop', '--', unitName]);
    await adapter.writeFileAtomic(unitPath, before);
    await runSystemctlChecked(adapter, scope, ['daemon-reload']);
    return 'The earlier service is in its place again.';
  }

  /** Starts it as `definition` says; when that one does not answer, it is as it was before. */
  async function replace(
    definition: string,
    {
      running,
      standing,
      stopped,
    }: Pick<SystemdStanding, 'running' | 'standing' | 'stopped'>,
    kept: KeptFiles | undefined,
  ): Promise<void> {
    const work = async () => {
      try {
        await apply(definition, kept ? { beforeRestore: kept.restore } : {});
        await waitUntilReady();
      } catch (cause) {
        if (!(cause instanceof SystemdUnitError) || cause.code !== 'NOT_READY')
          throw cause;
        if (standing === undefined) throw cause;
        // An apply that failed has put the earlier one back itself.
        if (cause.rolledBack) {
          const { rolledBack, rollbackError } = cause;
          const words = stopped
            ? 'The earlier service is in its place again.'
            : await backAgain();
          throw new SystemdUnitError('NOT_READY', `${messageOf(cause)}. ${words}`, {
            ...{ cause, rolledBack, rollbackError },
          });
        }
        if (standing === definition && !(await kept?.isChanged())) throw cause;
        const { words, ...outcome } = await outcomeOf(goBack(standing, !stopped, kept));
        throw new SystemdUnitError('NOT_READY', `${messageOf(cause)}. ${words}`, {
          ...{ cause, ...outcome },
        });
      }
    };
    await change.during(
      work,
      async (wasCutOff) => (await inspect()).pid !== null || (!running && !wasCutOff),
    );
  }

  /** Has the service start as `definition` says the next time, and starts nothing now. */
  async function replaceStopped(
    definition: string,
    { check, standing }: Pick<SystemdStanding, 'check' | 'standing'>,
    kept: KeptFiles | undefined,
  ): Promise<void> {
    try {
      await adapter.writeFileAtomic(unitPath, definition);
      await runSystemctlChecked(adapter, scope, ['daemon-reload']);
      // Whoever took it out of the start of the machine wants that to stay so too.
      if (check.unitFileState === 'enabled')
        await runSystemctlChecked(adapter, scope, ['enable', '--', unitName]);
    } catch (cause) {
      // Why it failed matters more than what could not be put back after it.
      if (standing !== undefined)
        await goBack(standing, false, kept).catch(() => undefined);
      throw cause;
    }
  }

  /** Does what replaces the program of the service, and puts that program back when it fails. */
  async function withWayBack<Result>(
    { standing }: SystemdStanding,
    files: readonly string[],
    work: (kept: KeptFiles | undefined) => Promise<Result>,
  ): Promise<Result> {
    const areNamed = async () => (await programs?.areOf(program)) ?? true;
    const kept =
      standing === undefined ? undefined : await keepFiles(files, programs, areNamed);
    try {
      return await work(kept);
    } catch (error) {
      await kept?.restore();
      throw error;
    } finally {
      await kept?.forget();
    }
  }

  return { replace, replaceStopped, withWayBack };
}
