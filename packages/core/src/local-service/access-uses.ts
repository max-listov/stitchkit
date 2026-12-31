/**
 * The rights that are used right now. They live in memory only: a right for one use whose service
 * stopped was not used up.
 */
import { abortReason, raceAbort } from '../internal/abort-race';
import type { AccessHolders, AccessUse } from './access-contract';
import type { AccessGrant, AccessWant } from './access-declaration';

/** The rights a use stands on: that of the program or its other holders first, then the one of its machine. */
export type AccessBasis<TWhere> = readonly [
  AccessGrant<TWhere>,
  ...(readonly AccessGrant<TWhere>[]),
];

/** One use that goes on. */
export interface RunningUse<TWhere> {
  readonly holders: AccessHolders;
  readonly want: AccessWant<TWhere>;
  basis: AccessBasis<TWhere>;
  abort(reason: Error): void;
}

/** Reads a source until its end, its reader's leave or the signal, whichever is first. */
function followed<T>(
  source: AsyncIterable<T>,
  signal: AbortSignal,
  end: (how: { spent: boolean }) => void,
): AsyncIterable<T> {
  return {
    [Symbol.asyncIterator]() {
      const iterator = source[Symbol.asyncIterator]();
      let isLeft = false;
      const leave = async (): Promise<void> => {
        if (isLeft) return;
        isLeft = true;
        signal.removeEventListener('abort', broken);
        await iterator.return?.();
      };
      // The source may wait for its next item for long, so it is left without waiting for it.
      const broken = (): void => {
        leave().catch(() => undefined);
      };
      if (signal.aborted) broken();
      else signal.addEventListener('abort', broken, { once: true });
      return {
        async next() {
          if (signal.aborted) throw abortReason(signal);
          if (isLeft) return { done: true, value: undefined };
          try {
            const item = await raceAbort(iterator.next(), signal);
            if (item.done !== true) return item;
            end({ spent: true });
          } catch (error) {
            end({ spent: false });
            broken();
            throw error;
          }
          await leave();
          return { done: true, value: undefined };
        },
        async return() {
          end({ spent: true });
          await leave();
          return { done: true, value: undefined };
        },
      };
    },
  };
}

/** The uses that go on. `spend` is told the rights for one use that a use has used up. */
export function createRunningUses<TWhere>(spend: (grantIds: readonly string[]) => void) {
  const running = new Set<RunningUse<TWhere>>();
  return {
    list: (): readonly RunningUse<TWhere>[] => [...running],
    /** The rights for one use that somebody else than `use` holds. */
    held(use?: RunningUse<TWhere>): ReadonlySet<string> {
      const others = [...running].filter((other) => other !== use);
      return new Set(
        others.flatMap(({ basis }) =>
          basis.filter(({ once }) => once).map(({ id }) => id),
        ),
      );
    },
    begin(
      holders: AccessHolders,
      want: AccessWant<TWhere>,
      basis: AccessBasis<TWhere>,
    ): AccessUse<TWhere> {
      const controller = new AbortController();
      const { signal } = controller;
      const use: RunningUse<TWhere> = {
        holders,
        want,
        basis,
        abort(reason) {
          if (running.delete(use)) controller.abort(reason);
        },
      };
      running.add(use);
      const end = ({ spent }: { readonly spent: boolean }): void => {
        if (!running.delete(use) || !spent) return;
        const once = use.basis.filter((grant) => grant.once).map(({ id }) => id);
        if (once.length > 0) spend(once);
      };
      return {
        grant: basis[0],
        signal,
        end,
        async run(work) {
          try {
            const value = await work(signal);
            end({ spent: true });
            return value;
          } finally {
            end({ spent: false });
          }
        },
        follow: (source) => followed(source, signal, end),
      };
    },
  };
}
