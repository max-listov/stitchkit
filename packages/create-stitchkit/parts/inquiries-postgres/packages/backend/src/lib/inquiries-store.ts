import type { Inquiry, InquiryPage, NoticeState, SendInquiry } from '@app/shared';
import { prisma } from './db';
import type { NoticeResult } from './notices';

const SHOWN = 50;

type Row = Awaited<ReturnType<typeof prisma.inquiry.findMany>>[number];

function inquiryOf({ key: _key, createdAt, ...row }: Row): Inquiry {
  return { ...row, createdAt: createdAt.toISOString() };
}

/** Stores an inquiry; nothing when one with this key is already there. */
export async function addInquiry(
  input: SendInquiry,
  notice: NoticeState,
): Promise<Inquiry | undefined> {
  const [row] = await prisma.inquiry.createManyAndReturn({
    data: [{ ...input, notice }],
    skipDuplicates: true,
  });
  return row && inquiryOf(row);
}

export async function readInquiries(offset: number): Promise<InquiryPage> {
  const [rows, total] = await Promise.all([
    prisma.inquiry.findMany({ orderBy: { id: 'desc' }, take: SHOWN, skip: offset }),
    prisma.inquiry.count(),
  ]);
  return { items: rows.map(inquiryOf), total };
}

/** What the owner has not been told yet, the oldest first. */
export async function waitingInquiries(): Promise<Inquiry[]> {
  const rows = await prisma.inquiry.findMany({
    where: { notice: { in: ['waiting', 'failing'] } },
    orderBy: { id: 'asc' },
  });
  return rows.map(inquiryOf);
}

export async function recordNotice({ id, error }: NoticeResult): Promise<void> {
  await prisma.inquiry.updateMany({
    where: { id },
    data: { noticeError: error, notice: error === null ? 'sent' : 'failing' },
  });
}
