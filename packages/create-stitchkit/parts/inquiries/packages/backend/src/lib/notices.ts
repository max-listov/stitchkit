import { type Inquiry, InquirySchema } from '@app/shared';
import {
  createNotificationOutbox,
  type NotificationOutboxState,
  type StateStore,
} from 'stitchkit/application';
import type { Receiver } from './receivers';

/** What came of the last try, kept on the inquiry itself. */
export interface NoticeResult {
  id: string;
  error: string | null;
}

export interface Notices {
  /** Takes an inquiry that is already stored. It never fails the visitor. */
  tell(inquiry: Inquiry): Promise<void>;
  close(): Promise<void>;
}

const LONGEST_WAIT_MS = 15 * 60_000;
/** A second, two, four, and in the end every quarter of an hour for as long as it takes. */
const waitAfter = (tries: number) => Math.min(1000 * 2 ** (tries - 1), LONGEST_WAIT_MS);

/** The queue lives in memory: the table holds what is not sent, and a start reads it. */
function memoryStore<State>(): StateStore<State> & { watch(): () => void } {
  let state: State | null = null;
  let last: Promise<unknown> = Promise.resolve();
  return {
    read: async () => state,
    update(transition) {
      const next = last.then(async () => {
        const changed = await transition(state, { assertHeld: async () => undefined });
        state = changed.state;
        return changed.result;
      });
      last = next.catch(() => undefined);
      return next;
    },
    // Only this process writes it, and the queue knows what it took itself.
    watch: () => () => undefined,
  };
}

/** One line for the owner. A library may put the address it called into its message. */
function reasonOf(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replaceAll(/\S+:\/\/\S+/g, '…').slice(0, 300);
}

/** Tells the owner about every inquiry, again and again until it arrives. */
export function openNotices(settings: {
  receiver: Receiver;
  record(result: NoticeResult): Promise<void>;
  waitAfter?: (tries: number) => number;
}): Notices {
  const { receiver, record } = settings;
  const outbox = createNotificationOutbox<Inquiry>({
    store: memoryStore<NotificationOutboxState<Inquiry>>(),
    payloadSchema: InquirySchema,
    async send({ payload }) {
      try {
        await receiver(payload);
      } catch (error) {
        await record({ id: payload.id, error: reasonOf(error) });
        throw error;
      }
      await record({ id: payload.id, error: null });
    },
    // A wrong token is repaired by the owner, and until then the inquiry waits.
    classify: () => ({ retryable: true }),
    // At a quarter of an hour each, more than three months.
    maxAttempts: 10_000,
    maxQueue: 10_000,
    maxStateBytes: 64 * 1024 * 1024,
    backoffMs: settings.waitAfter ?? waitAfter,
    onError: (error) => console.error('The queue of messages failed', error),
  });
  outbox.start();
  return {
    async tell(inquiry) {
      try {
        await outbox.enqueue({ key: inquiry.id, payload: inquiry });
      } catch (error) {
        console.error(`Inquiry ${inquiry.id} is stored and waits for a restart`, error);
      }
    },
    close: () => outbox.stop(),
  };
}
