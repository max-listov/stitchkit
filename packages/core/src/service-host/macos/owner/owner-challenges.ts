import { serializeCanonicalJson } from '../../../internal/canonical-json';
import { computeSha256Hex } from '../../artifact-manifest';
import {
  type MacosOwnerChallenge,
  type MacosOwnerPhoneChallenge,
  type MacosOwnerPhoneCheck,
  type MacosOwnerPhoneDecision,
  type MacosOwnerProof,
  OwnerChallengeSchema,
} from './owner-phone-contract';
import { type OwnerWords, ownerWordsOf } from './owner-words';

/** Whoever guesses at a signature takes the challenge along. */
const MAX_REFUSED = 3;

/** What a phone is asked. Give the same to `challenge` and to `confirm`. */
export interface MacosOwnerPhoneQuestion {
  /** What the question is about, for example the ID of a request: the same as the `key` of `ask`. */
  readonly key: string;
  readonly reason: string;
  /** Everything a person has to know: the account, who gets it, every attachment. */
  readonly details?:
    | readonly { readonly label: string; readonly value: string }[]
    | undefined;
  /**
   * What will be carried out, as JSON, with a digest for every attachment. When it is another one by
   * the time the signature comes, the signature allows nothing.
   */
  readonly content: unknown;
}

interface Matter {
  readonly key: string;
  readonly words: OwnerWords;
  readonly content: string;
}

/** A decision that is still open. */
interface Decision {
  readonly promise: Promise<MacosOwnerPhoneDecision>;
  readonly resolve: (decision: MacosOwnerPhoneDecision) => void;
  readonly reject: (error: unknown) => void;
}

interface Issued extends Matter {
  readonly bytes: string;
  readonly until: number;
  refused: number;
  check?: { readonly said: MacosOwnerPhoneCheck; readonly end: Decision } | undefined;
}

const matterOf = ({ key, content, ...words }: MacosOwnerPhoneQuestion): Matter => ({
  key,
  words: ownerWordsOf(words),
  content: computeSha256Hex(serializeCanonicalJson(content)),
});

const isSame = (one: Matter, other: Matter) =>
  one.content === other.content &&
  serializeCanonicalJson(one.words) === serializeCanonicalJson(other.words);

/** The challenges of one service, each good for one action. */
export type OwnerChallenges = ReturnType<typeof createOwnerChallenges>;

/** They live in memory only: a restart of the service ends them all. */
export function createOwnerChallenges({
  party,
  standsMs,
  changed,
}: {
  readonly party: Pick<MacosOwnerChallenge, 'program' | 'machine'>;
  readonly standsMs: number;
  /** The signature that has to be checked is another one now. */
  readonly changed: () => void;
}) {
  const issued = new Map<string, Issued>();

  function burn(ask: string, decision: MacosOwnerPhoneDecision): void {
    const check = issued.get(ask)?.check;
    issued.delete(ask);
    if (!check) return;
    check.end.resolve(decision);
    changed();
  }

  /** The question is answered, closed or asked anew: no signature given before counts. */
  function end(key?: string): void {
    for (const [ask, one] of issued)
      if (key === undefined || one.key === key) burn(ask, 'withdrawn');
  }

  /** Lets go of a check. The challenge stands, so the phone may try again. */
  function release(one: Issued, say: (end: Decision) => void): void {
    const { check } = one;
    if (!check) return;
    one.check = undefined;
    say(check.end);
    changed();
  }

  const checking = (check: string) =>
    [...issued].find(([, one]) => one.check?.said.id === check);

  return {
    end,
    /** Whether a phone could still answer. */
    stands: () => [...issued.values()].some(({ until }) => performance.now() < until),
    /** The signature the app has to check now: one at a time, like the questions. */
    check: () => [...issued.values()].find(({ check }) => check)?.check?.said ?? null,

    issue(question: MacosOwnerPhoneQuestion): MacosOwnerPhoneChallenge {
      const matter = matterOf(question);
      const now = performance.now();
      for (const [ask, { until }] of issued) if (now >= until) burn(ask, 'expired');
      end(matter.key);
      const ask = crypto.randomUUID();
      const expiresAt = new Date(Date.now() + standsMs).toISOString();
      const said = OwnerChallengeSchema.parse({
        v: 1,
        purpose: 'allow',
        ...party,
        ask,
        nonce: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64'),
        ...matter.words,
        content: matter.content,
        expiresAt,
      });
      const bytes = Buffer.from(JSON.stringify(said)).toString('base64');
      issued.set(ask, { ...matter, bytes, until: now + standsMs, refused: 0 });
      return { ask, challenge: bytes, expiresAt };
    },

    /** Hands a signature to the app, unless the service sees by itself that it allows nothing. */
    submit(
      question: MacosOwnerPhoneQuestion,
      { ask, keyId, signature }: MacosOwnerProof,
    ): MacosOwnerPhoneDecision | { readonly check: string; readonly end: Decision } {
      const matter = matterOf(question);
      const one = issued.get(ask);
      if (!one || one.key !== matter.key) return 'expired';
      if (performance.now() >= one.until) {
        burn(ask, 'expired');
        return 'expired';
      }
      if (!isSame(one, matter)) {
        burn(ask, 'changed');
        return 'changed';
      }
      if (one.check) return 'already-asked';
      const said = { id: crypto.randomUUID(), challenge: one.bytes, keyId, signature };
      const waits: Decision = Promise.withResolvers();
      one.check = { said, end: waits };
      changed();
      return { check: said.id, end: waits };
    },

    /** Nobody waits for this check any more. */
    leave(check: string): void {
      const found = checking(check);
      if (found) release(found[1], (waits) => waits.resolve('withdrawn'));
    },

    /** The app could not find out. That says nothing about the signature. */
    fail(check: string, error: unknown): void {
      const found = checking(check);
      if (found) release(found[1], (waits) => waits.reject(error));
    },

    /** What the app found out. Returns the key of the question when it is allowed now. */
    answer(check: string, isGood: boolean): string | undefined {
      const found = checking(check);
      if (!found) return undefined;
      const [ask, one] = found;
      if (isGood) {
        const isLate = performance.now() >= one.until;
        burn(ask, isLate ? 'expired' : 'confirmed');
        return isLate ? undefined : one.key;
      }
      one.refused += 1;
      if (one.refused >= MAX_REFUSED) burn(ask, 'refused');
      else release(one, (waits) => waits.resolve('refused'));
      return undefined;
    },
  };
}
