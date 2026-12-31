/** The word of the owner, before a yes of anybody else counts. */
import { linkAbortSignals } from '../internal/abort-race';
import type {
  MacosOwnerPhoneChallenge,
  MacosOwnerProof,
} from '../service-host/macos/owner/owner-phone-contract';
import type { ProgramDecision } from './contract';

/** The words in which the owner is asked before a yes counts. They come from the program, never from the agent. */
export interface ProgramOwnerQuestion<TContent = unknown> {
  /** What macOS shows after the name of the app: “Messages wants to <reason>”. */
  readonly reason: string;
  /** Everything a person has to know: the account, who gets it, how long it lasts. */
  readonly details?:
    | readonly { readonly label: string; readonly value: string }[]
    | undefined;
  /**
   * What will be carried out, as JSON: the whole text, who gets it, a digest of every file, the
   * permission as it will be kept. `take` gets exactly this. When it is another one after the owner
   * said yes, nothing is allowed.
   */
  readonly content: TContent;
}

/** Who asks the owner: `createMacosOwnerAsks` is one. */
export interface ProgramOwner {
  ask(
    question: Omit<ProgramOwnerQuestion, 'content'> & { readonly key: string },
    options: { readonly signal: AbortSignal },
  ): Promise<ProgramDecision>;
  isAsking(key: string): boolean;
  onChange(listener: () => void): () => void;
  /** Without it no phone can answer. */
  readonly phone?: {
    challenge(
      question: ProgramOwnerQuestion & { readonly key: string },
    ): MacosOwnerPhoneChallenge;
    confirm(
      question: ProgramOwnerQuestion & { readonly key: string },
      proof: MacosOwnerProof,
      options: { readonly signal: AbortSignal },
    ): Promise<ProgramDecision>;
  };
}

/** Asks the owner, and takes a question back when it or the caller is gone. */
export function createOwnerAsking(owner: ProgramOwner) {
  /** What the owner is asked now, by the question it is about. */
  const standing = new Map<string, Set<AbortController>>();
  return {
    async ask(
      question: ProgramOwnerQuestion & { readonly key: string },
      proof: MacosOwnerProof | undefined,
      leaves: AbortSignal | undefined,
    ): Promise<ProgramDecision> {
      const { key, reason, details } = question;
      const gone = new AbortController();
      const { signal, release } = linkAbortSignals(leaves, gone.signal);
      const calls = standing.get(key) ?? new Set();
      standing.set(key, calls.add(gone));
      try {
        if (!proof)
          return await owner.ask(
            { key, reason, ...(details && { details }) },
            { signal },
          );
        return owner.phone
          ? await owner.phone.confirm(question, proof, { signal })
          : 'refused';
      } finally {
        release();
        calls.delete(gone);
        if (calls.size === 0) standing.delete(key);
      }
    },
    /** Takes back every question that is not among these. */
    keep(keys: () => readonly string[]): void {
      if (standing.size === 0) return;
      const kept = new Set(keys());
      for (const [key, calls] of standing)
        if (!kept.has(key)) for (const call of calls) call.abort();
    },
  };
}
