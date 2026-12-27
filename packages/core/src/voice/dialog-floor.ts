import type { VoiceDialogAnswerSpeech } from './dialog-contract';

/**
 * Simultaneous-start floor arbitration for a live voice conversation: when both sides start
 * within `simultaneousStartMs`, the configured floor-keeper keeps speaking up to `floorKeepMs`
 * while the other side yields, preventing mutual silence/restart deadlocks.
 */

const DEFAULT_AIR_GAP_MS = 200;
const DEFAULT_UNHEARD_LEAD_MS = 100;

/** Verdict returned by {@link VoiceDialogFloor.heard}. */
export type VoiceDialogFloorVerdict = 'keep' | 'give-way';

/** Simultaneous-start floor arbitrator bound to one conversation. */
export interface VoiceDialogFloor<TSpeech = VoiceDialogAnswerSpeech> {
  /** Evaluate a far-end voice onset at `atMs` (heard to continue at `foundAtMs`) over `speech`. */
  heard(
    speech: TSpeech,
    voice: { readonly atMs: number; readonly foundAtMs: number },
  ): VoiceDialogFloorVerdict;
  /** True while `speech` is actively keeping the floor over a simultaneous start. */
  keeps(speech: TSpeech | null): boolean;
  /** Release any held floor state when the answer finishes or is cancelled. */
  release(): void;
}

/** Options for {@link createVoiceDialogFloor}. */
export interface CreateVoiceDialogFloorOptions {
  /** True when this side keeps the floor on simultaneous starts (e.g. the side that initiated). */
  readonly keeps: boolean;
  /** Window (ms) within which two starts count as simultaneous. */
  readonly simultaneousStartMs: number;
  /** Maximum duration (ms) the floor is kept if the far-end voice continues speaking. */
  readonly floorKeepMs: number;
  /** Whether this side's voice was on the line at `atMs` or within `tailMs` before it. */
  readonly onAirAt: (atMs: number, tailMs: number) => boolean;
  /** Maximum gap between pieces of one answer treated as continuous air time (default `200` ms). */
  readonly airGapMs?: number;
  /** Lead time before our voice where far-end audio still could not have been heard (default `100` ms). */
  readonly unheardLeadMs?: number;
}

/** Create a simultaneous-start floor arbitrator. */
export function createVoiceDialogFloor<TSpeech = VoiceDialogAnswerSpeech>(
  options: CreateVoiceDialogFloorOptions,
): VoiceDialogFloor<TSpeech> {
  const { simultaneousStartMs, floorKeepMs, onAirAt } = options;
  const airGapMs = options.airGapMs ?? DEFAULT_AIR_GAP_MS;
  const unheardLeadMs = options.unheardLeadMs ?? DEFAULT_UNHEARD_LEAD_MS;
  let kept: { readonly speech: TSpeech; readonly sinceMs: number } | null = null;

  const begunTogether = (atMs: number): boolean =>
    !onAirAt(atMs - simultaneousStartMs, airGapMs) &&
    onAirAt(atMs + unheardLeadMs, unheardLeadMs + simultaneousStartMs);

  return {
    heard(speech, { atMs, foundAtMs }) {
      if (kept?.speech === speech && kept.sinceMs === atMs) {
        if (foundAtMs - atMs < floorKeepMs) return 'keep';
        kept = null;
        return 'give-way';
      }
      kept = null;
      if (!options.keeps || !begunTogether(atMs)) return 'give-way';
      kept = { speech, sinceMs: atMs };
      return 'keep';
    },
    keeps(speech) {
      return speech !== null && kept?.speech === speech;
    },
    release() {
      kept = null;
    },
  };
}
