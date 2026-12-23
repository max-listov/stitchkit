/**
 * Run the steps of a plan. Before each one the machine is what it was in the plan, or the step is
 * skipped; after each one the machine is read again. The installer's word is never enough for a
 * success, and an end nobody saw is `unknown`.
 */
import { createHash } from 'node:crypto';
import { withSignalDeadline } from '../internal/deadline';
import { messageOf } from '../internal/error-message';
import { compareCliVersions } from '../internal/version-order';
import { type BunLocation, installBunScript } from './bun-release';
import type { ProductMachine } from './machine';
import type { MachineReading } from './machine-reading';
import { installScript } from './machine-script';
import { createOutputTail } from './output-tail';
import type { PreparedStep } from './planner';
import { oneLine } from './reason';
import { PRODUCT_INSTALLER_EXIT, ProductInstallReportSchema } from './release';
import type { ProductInstallEvent, ProductPlanStep, ProductStepOutcome } from './result';

/** What every step of one installer shares. */
export interface StepOptions {
  readonly machine: ProductMachine;
  /** One run over the machine for all of these products. */
  readonly read: (
    products: readonly string[],
    signal: AbortSignal | undefined,
  ) => Promise<MachineReading>;
  readonly installTimeoutMs: number;
  readonly bunLocation: BunLocation;
}

/** The script of one step; a folder is made readable on the machine first. */
async function stepScript(
  { machine, bunLocation }: StepOptions,
  { payload }: PreparedStep,
  signal: AbortSignal,
): Promise<string> {
  if (payload.kind === 'bun') return installBunScript(payload.release, bunLocation);
  const { entry, release } = payload;
  const folder =
    entry.source.kind === 'folder'
      ? await machine.shareFolder?.(entry.source.path, signal)
      : undefined;
  return installScript({
    release,
    installerSha256: createHash('sha256').update(release.installer).digest('hex'),
    ...(folder !== undefined && { folder }),
  });
}

type StepObserver = ((event: ProductInstallEvent) => void) | undefined;

/** Run every step it still can: a step that is not done holds back only those that require it. */
export async function runSteps(
  options: StepOptions,
  steps: readonly PreparedStep[],
  /** The reading the plan was made from. */
  planned: MachineReading,
  signal: AbortSignal,
  onEvent: StepObserver,
): Promise<ProductStepOutcome[]> {
  const outcomes: ProductStepOutcome[] = [];
  let reading = planned;
  for (const [index, prepared] of steps.entries()) {
    const reason = whySkipped(prepared.step, reading, outcomes, signal);
    let outcome: ProductStepOutcome;
    if (reason === null) {
      onEvent?.({
        type: 'step-started',
        step: prepared.step,
        index: index + 1,
        total: steps.length,
      });
      const rest = steps.slice(index).map(({ step }) => step.product);
      const ran = await runStep(options, prepared, rest, signal, onEvent);
      outcome = ran.outcome;
      reading = ran.reading ?? reading;
    } else {
      const { product, fromVersion, toVersion } = prepared.step;
      outcome = {
        product,
        outcome: 'skipped',
        fromVersion,
        toVersion,
        observedVersion: reading.product(product).version,
        reason: oneLine(reason),
      };
    }
    outcomes.push(outcome);
    onEvent?.({ type: 'step-finished', result: outcome });
  }
  return outcomes;
}

/** Why a step must not start now, or `null`. */
function whySkipped(
  step: ProductPlanStep,
  reading: MachineReading,
  outcomes: readonly ProductStepOutcome[],
  signal: AbortSignal,
): string | null {
  if (signal.aborted) return 'the installation was cancelled before it';
  const missing = step.requires.find(
    (id) => outcomes.find(({ product }) => product === id)?.outcome !== 'done',
  );
  if (missing !== undefined) return `it requires ${missing}, which was not installed`;
  const { presence, version, status, reason } = reading.product(step.product);
  if (presence === 'unknown') return `what is installed is unknown now: ${reason}`;
  if (version !== step.fromVersion)
    return `${version ?? 'nothing'} is installed now, and the plan was made for ${step.fromVersion ?? 'nothing'}`;
  const limit = status?.update;
  return limit && (compareCliVersions(step.toVersion, limit.maxVersion) ?? 1) > 0
    ? `it may go no further than ${limit.maxVersion} now: ${limit.reason}`
    : null;
}

/** Run one step, then read back what the machine has: this product and those still to come. */
async function runStep(
  options: StepOptions,
  prepared: PreparedStep,
  readAfter: readonly string[],
  signal: AbortSignal,
  onEvent: StepObserver,
): Promise<{ outcome: ProductStepOutcome; reading: MachineReading | null }> {
  const { machine, read, installTimeoutMs } = options;
  const { product, fromVersion, toVersion } = prepared.step;
  const tail = createOutputTail();
  let ended: { exitCode: number | null } | { stopped: string };
  let started = false;
  try {
    ended = await withSignalDeadline(
      installTimeoutMs,
      signal,
      () => new Error(`${product} was not installed in ${installTimeoutMs} ms`),
      async (deadline) => {
        const script = await stepScript(options, prepared, deadline);
        started = true;
        return machine.run({
          script,
          signal: deadline,
          onOutput: (bytes, channel) => {
            const text = tail.push(bytes, channel);
            if (text !== '') onEvent?.({ type: 'output', product, channel, text });
          },
        });
      },
    );
  } catch (error) {
    ended = { stopped: messageOf(error) || 'the installation was stopped' };
  }
  const unfinished = signal.aborted ? 'cancelled' : 'failed';
  const result = (
    outcome: ProductStepOutcome['outcome'],
    reason: string | null,
    observedVersion: string | null,
  ): ProductStepOutcome => ({
    product,
    outcome,
    fromVersion,
    toVersion,
    observedVersion,
    reason: reason === null ? null : oneLine(reason),
  });
  if (!started && 'stopped' in ended)
    return { outcome: result(unfinished, ended.stopped, null), reading: null };

  // Asked with a deadline of its own: a cancelled installation is still read back.
  const reading = await read(readAfter, undefined);
  const after = reading.product(product);
  const observed = after.version;
  const outcome = (): ProductStepOutcome => {
    if (after.presence === 'unknown')
      return result('unknown', `the installer ended and ${after.reason}`, null);
    // A machine may answer a cancellation with a code of its own instead of rejecting.
    if (
      'stopped' in ended ||
      ended.exitCode === null ||
      (signal.aborted && ended.exitCode !== PRODUCT_INSTALLER_EXIT.done)
    ) {
      const why = 'stopped' in ended ? ended.stopped : 'the installer was stopped';
      return observed === fromVersion
        ? result(unfinished, why, observed)
        : result(
            'unknown',
            `${why}; ${observed ?? 'nothing'} is installed now`,
            observed,
          );
    }
    if (ended.exitCode !== PRODUCT_INSTALLER_EXIT.done)
      return result(
        ended.exitCode === PRODUCT_INSTALLER_EXIT.refused ? 'refused' : 'failed',
        tail.lastError() ?? `the installer ended with ${ended.exitCode}`,
        observed,
      );
    if (observed !== toVersion)
      return result(
        'failed',
        `the installer reported success, and ${observed ?? 'nothing'} is installed`,
        observed,
      );
    const isBun = prepared.payload.kind === 'bun';
    return result(
      'done',
      isBun ? null : reportProblem(tail, product, toVersion),
      observed,
    );
  };
  return { outcome: outcome(), reading };
}

/** What is wrong with the installer's own answer, when the machine already has the version. */
function reportProblem(
  tail: { lastLine(): string | null },
  product: string,
  toVersion: string,
): string | null {
  let json: unknown;
  try {
    json = JSON.parse(tail.lastLine() ?? '');
  } catch {
    return 'the installer printed no report';
  }
  const report = ProductInstallReportSchema.safeParse(json);
  return report.success &&
    report.data.tool === product &&
    report.data.toVersion === toVersion
    ? null
    : 'the report of the installer does not follow the contract';
}
