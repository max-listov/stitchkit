import { inquiriesContract } from '@app/shared';
import { implement } from 'stitchkit/server';
import type { Feature } from './feature';
import {
  addInquiry,
  readInquiries,
  recordNotice,
  waitingInquiries,
} from './inquiries-store';
import { openNotices } from './notices';
import type { Receiver } from './receivers';
import { createVisitorLimit } from './visitor-limit';

/**
 * Inquiries of the visitors. One is stored before anybody is told about it, so a receiver
 * that is away costs nothing but time.
 */
export async function openInquiries(receiver: Receiver | undefined): Promise<Feature> {
  const limit = createVisitorLimit({ windowSeconds: 10 * 60, each: 5, together: 60 });
  const notices = receiver && openNotices({ receiver, record: recordNotice });
  for (const inquiry of notices ? await waitingInquiries() : []) {
    await notices?.tell(inquiry);
  }
  return {
    service: implement(inquiriesContract, {
      async send({ input, ipAddress }) {
        limit.take(ipAddress);
        const stored = await addInquiry(input, notices ? 'waiting' : 'none');
        // Nothing is stored when these words came before and the answer was lost.
        if (stored) await notices?.tell(stored);
        return { received: true };
      },
      list: ({ input }) => readInquiries(input.offset),
    }),
    reads: ['list'],
    async close() {
      limit.close();
      await notices?.close();
    },
  };
}
