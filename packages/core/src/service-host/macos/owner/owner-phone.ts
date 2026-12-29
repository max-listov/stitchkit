import type { MacosOwnerPhoneQuestion, OwnerChallenges } from './owner-challenges';
import type {
  MacosOwnerPhoneChallenge,
  MacosOwnerPhoneDecision,
  MacosOwnerProof,
} from './owner-phone-contract';
import { ownerRefusal } from './owner-refusal';

/** How long the app may take to check a signature, its start not included. It asks nobody. */
const CHECK_MS = 5_000;

/**
 * The answer of the owner from a phone. The phone shows a challenge and signs it after Face ID, and the
 * app on the Mac checks the signature. Whoever carries the two is not trusted with anything.
 */
export interface MacosOwnerPhone {
  /**
   * What the phone shows and signs. It stands as long as a question at the Mac, for one action, and
   * ends the one given before for the same `key`. Ask for it when the person opens the question.
   */
  challenge(question: MacosOwnerPhoneQuestion): MacosOwnerPhoneChallenge;
  /**
   * Has the app check the signature. Give the question as it is now, not as it was: the service sees
   * by it that nothing has changed. One `confirmed` allows one action, so do it in the same call.
   */
  confirm(
    question: MacosOwnerPhoneQuestion,
    proof: MacosOwnerProof,
    options?: { readonly signal?: AbortSignal },
  ): Promise<MacosOwnerPhoneDecision>;
  /** The question was answered or closed without the app: no signature for it counts any more. */
  end(key: string): void;
}

/** `wake` ends when the app listens. */
export function ownerPhone({
  challenges,
  wake,
  isClosed,
}: {
  readonly challenges: OwnerChallenges;
  readonly wake: () => Promise<void>;
  readonly isClosed: () => boolean;
}): MacosOwnerPhone {
  return {
    challenge(question) {
      const given = challenges.issue(question);
      // While the person reads. What goes wrong here goes wrong in `confirm` again, and is said there.
      if (!isClosed()) wake().catch(() => undefined);
      return given;
    },
    async confirm(question, proof, { signal } = {}) {
      if (isClosed() || signal?.aborted) return 'withdrawn';
      const given = challenges.submit(question, proof);
      if (typeof given === 'string') return given;
      const { check, end } = given;
      const leave = () => challenges.leave(check);
      signal?.addEventListener('abort', leave, { once: true });
      let late: ReturnType<typeof setTimeout> | undefined;
      let isOver = false;
      wake().then(() => {
        if (isOver) return;
        late = setTimeout(
          () =>
            end.reject(
              ownerRefusal(
                'OWNER_APP_SILENT',
                'The app did not check the signature in time.',
              ),
            ),
          CHECK_MS,
        );
      }, end.reject);
      try {
        return await end.promise;
      } finally {
        isOver = true;
        clearTimeout(late);
        signal?.removeEventListener('abort', leave);
        leave();
      }
    },
    end: (key) => challenges.end(key),
  };
}
