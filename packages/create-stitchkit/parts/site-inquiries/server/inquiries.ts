import { implement } from 'stitchkit/server';
import { inquiriesContract } from '../src/inquiries/contract';
import { addInquiry, recordNotice, waitingInquiries } from './inquiries-store';
import { openNotices } from './notices';
import type { Receiver } from './receivers';
import { createVisitorLimit } from './visitor-limit';

/**
 * Takes the inquiries. One is stored before anybody is told about it, so a receiver that is
 * away costs nothing but time.
 */
export async function openInquiries(receiver: Receiver | undefined) {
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
    }),
    async close(): Promise<void> {
      limit.close();
      await notices?.close();
    },
  };
}
