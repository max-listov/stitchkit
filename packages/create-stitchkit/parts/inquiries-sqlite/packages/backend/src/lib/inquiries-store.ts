import {
  type Inquiry,
  type InquiryPage,
  InquirySchema,
  type NoticeState,
  type SendInquiry,
} from '@app/shared';
import { z } from 'zod';
import { database } from './db';
import type { NoticeResult } from './notices';

const SHOWN = 50;
const CountSchema = z.object({ total: z.number() });

/** Stores an inquiry; nothing when one with this key is already there. */
export async function addInquiry(
  { key, ...words }: SendInquiry,
  notice: NoticeState,
): Promise<Inquiry | undefined> {
  const inquiry = {
    ...words,
    id: Bun.randomUUIDv7(),
    createdAt: new Date().toISOString(),
    notice,
    noticeError: null,
  };
  const { changes } = database()
    .query(
      `INSERT INTO inquiries (id, key, name, contact, message, createdAt, notice)
       VALUES ($id, $key, $name, $contact, $message, $createdAt, $notice)
       ON CONFLICT (key) DO NOTHING`,
    )
    .run({
      id: inquiry.id,
      key,
      name: inquiry.name,
      contact: inquiry.contact,
      message: inquiry.message,
      createdAt: inquiry.createdAt,
      notice,
    });
  return changes === 1 ? inquiry : undefined;
}

export async function readInquiries(offset: number): Promise<InquiryPage> {
  const items = database()
    .query('SELECT * FROM inquiries ORDER BY id DESC LIMIT $shown OFFSET $offset')
    .all({ shown: SHOWN, offset });
  const count = database().query('SELECT count(*) AS total FROM inquiries').get();
  return {
    items: z.array(InquirySchema).parse(items),
    total: CountSchema.parse(count).total,
  };
}

/** What the owner has not been told yet, the oldest first. */
export async function waitingInquiries(): Promise<Inquiry[]> {
  const rows = database()
    .query("SELECT * FROM inquiries WHERE notice IN ('waiting', 'failing') ORDER BY id")
    .all();
  return z.array(InquirySchema).parse(rows);
}

export async function recordNotice({ id, error }: NoticeResult): Promise<void> {
  database()
    .query('UPDATE inquiries SET notice = $notice, noticeError = $error WHERE id = $id')
    .run({ id, error, notice: error === null ? 'sent' : 'failing' });
}
