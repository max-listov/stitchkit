import { closeDatabase } from './db';
import { readInquiries } from './inquiries-store';

/** `bun run inquiries [how many to skip]`: what came, the newest first. */
const NOTICE = {
  none: 'kept here only',
  waiting: 'being sent',
  failing: 'NOT SENT',
  sent: 'sent',
};
const offset = Number(process.argv[2] ?? 0);
if (!Number.isSafeInteger(offset) || offset < 0) {
  console.error('Usage: bun run inquiries [how many to skip]');
  process.exit(2);
}
const { items, total } = await readInquiries(offset);
closeDatabase();
for (const { createdAt, name, contact, message, notice, noticeError } of items) {
  const state = noticeError ? `${NOTICE[notice]}: ${noticeError}` : NOTICE[notice];
  console.log(`${createdAt}  ${name} · ${contact}  [${state}]\n${message}\n`);
}
console.log(
  `${total} in all, shown from ${items.length === 0 ? 0 : offset + 1} to ${offset + items.length}`,
);
