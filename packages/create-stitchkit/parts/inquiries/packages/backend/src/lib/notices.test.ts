import { expect, test } from 'bun:test';
import type { Inquiry } from '@app/shared';
import { type NoticeResult, openNotices } from './notices';

const inquiry: Inquiry = {
  id: 'one',
  createdAt: '2026-01-01T10:00:00.000Z',
  name: 'Ada',
  contact: 'ada@example.com',
  message: 'Hello',
  notice: 'waiting',
  noticeError: null,
};

test('a message is tried again until it arrives, and every try is on record', async () => {
  const tries: string[] = [];
  const results: NoticeResult[] = [];
  let finish: (() => void) | undefined;
  const arrived = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const notices = openNotices({
    receiver: async ({ id }) => {
      tries.push(id);
      if (tries.length < 3)
        throw new Error('No answer from https://token@hook.example/x');
    },
    record: async (result) => {
      results.push(result);
      if (result.error === null) finish?.();
    },
    waitAfter: () => 1,
    pollIntervalMs: 10,
  });
  await notices.tell(inquiry);
  await arrived;
  await notices.close();
  expect(tries).toEqual(['one', 'one', 'one']);
  expect(results).toEqual([
    { id: 'one', error: 'No answer from …' },
    { id: 'one', error: 'No answer from …' },
    { id: 'one', error: null },
  ]);
});
