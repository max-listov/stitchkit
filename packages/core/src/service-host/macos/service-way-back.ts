/** The service as it was before an installation, and how it gets there when the new one does not answer. */
import { messageOf } from '../../internal/error-message';
import { computeSha256Hex } from '../artifact-manifest';
import type { KeptFiles } from '../kept-files';
import { inspectLaunchdJob } from '../launchd';
import type { LaunchdJobInspection } from '../launchd-inspect';
import type { LaunchdHostAdapter } from '../launchd-plist';
import { MacosAppError } from './app-error';
import { macosPathExists } from './runner';
import type { MacosServiceStatus } from './service-options';
import type { EarlierPlace } from './service-place';
import { isScheduled } from './service-schedule';

/** What to say of the service from before when launchd has it again. */
export const IN_ITS_PLACE = 'The earlier service is in its place again.';

const asText = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/** How the way back ended, for the error that made it necessary. */
const outcomeOf = (wayBack: Promise<string>) =>
  wayBack.then(
    (words) => ({ isBack: true, words }),
    (error: unknown) => ({
      isBack: false,
      words: `The earlier service could not be put back: ${messageOf(error)}`,
    }),
  );

/** The service as an installation finds it. */
export interface FormerService {
  readonly definition: Uint8Array;
  readonly mode: number;
  /** What launchd started. */
  readonly program: string;
  readonly job: LaunchdJobInspection;
  readonly isElsewhere: boolean;
  /** Why it could not be started again; then there is no way back to it. */
  readonly lost: string | undefined;
}

/** What the job of a service is started and stopped with. */
interface WayBackOptions {
  readonly adapter: LaunchdHostAdapter;
  readonly app: string | undefined;
  /** Waits until the service from before answers, and says how that went. */
  readonly backAgain: () => Promise<string>;
  readonly job: () => Parameters<typeof inspectLaunchdJob>[0];
  readonly label: string;
  /** Has launchd start `program` by a definition. */
  readonly load: (definition: string, program: string, mode: number) => Promise<unknown>;
  readonly logPath: string;
  readonly plistMode: number;
  readonly plistPath: string;
  readonly program: string;
  /** The same for this service, and waits until it answers. */
  readonly start: (definition: string) => Promise<MacosServiceStatus>;
  readonly unload: () => Promise<unknown>;
}

export function createWayBack({
  adapter,
  app,
  backAgain,
  job,
  label,
  load,
  logPath,
  plistMode,
  plistPath,
  program,
  start,
  unload,
}: WayBackOptions) {
  /** What there is to go back to, asked before anything is replaced. */
  async function former(
    loaded: LaunchdJobInspection,
    earlier: EarlierPlace | undefined,
  ): Promise<FormerService | undefined> {
    const definition = await adapter.readFile(plistPath);
    if (definition === null) return undefined;
    const place = await adapter.inspectPath(plistPath);
    const from = earlier?.program ?? program;
    return {
      ...{ definition, program: from, job: loaded, isElsewhere: earlier !== undefined },
      mode: place.kind === 'file' ? place.mode : plistMode,
      lost: !(await macosPathExists(from))
        ? `The earlier program ${from} was gone already`
        : loaded.loaded && loaded.pid === null && !isScheduled(asText(definition))
          ? 'The earlier service did not run either'
          : undefined,
    };
  }

  /** Starts the service as `definition` says, or leaves it as it was before. */
  async function replace(
    definition: string,
    before: FormerService | undefined,
    kept: KeptFiles | undefined,
  ): Promise<MacosServiceStatus> {
    try {
      return await start(definition);
    } catch (cause) {
      if (!before || !kept) throw cause;
      const isSame =
        computeSha256Hex(before.definition) === computeSha256Hex(definition) &&
        !(await kept.isChanged());
      // There is no other build to go back to.
      if (isSame) throw cause;
      if (before.lost) await kept.forget();
      const outcome = before.lost
        ? {
            isBack: false,
            words: `${before.lost}, so the new one stays; its output is in ${logPath}`,
          }
        : await outcomeOf(goBack(before, kept));
      const what = before.isElsewhere ? `did not move to ${app}` : 'was not updated';
      throw new MacosAppError(
        'NOT_READY',
        `The service ${label} ${what}: ${messageOf(cause)}. ${outcome.words}`,
        { cause, earlierIsBack: outcome.isBack },
      );
    }
  }

  /** Answers with what to say of it. */
  async function goBack(before: FormerService, kept: KeptFiles): Promise<string> {
    const now = await inspectLaunchdJob(job());
    // launchd refused the new one, and the earlier runs again from where nothing was replaced.
    const isBack =
      before.job.loaded &&
      now.program === before.program &&
      now.pid !== null &&
      !kept.holds(before.program);
    if (now.loaded && !isBack) await unload();
    await kept.restore();
    if (isBack) return backAgain();
    const { definition, mode } = before;
    await adapter.writeFileAtomic(plistPath, definition, { mode });
    if (!before.job.loaded) return IN_ITS_PLACE;
    await load(asText(definition), before.program, mode);
    return isScheduled(asText(definition)) ? IN_ITS_PLACE : backAgain();
  }

  return { former, replace };
}
