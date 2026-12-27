import { z } from 'zod';

/** What a visitor fills in. A message names the words of the form that say it. */
export const InquiryFormSchema = z.object({
  name: z.string().trim().min(1, 'nameMissing').max(80, 'tooLong'),
  contact: z.string().trim().min(1, 'contactMissing').max(120, 'tooLong'),
  message: z.string().trim().min(1, 'messageMissing').max(2000, 'tooLong'),
});

export const SendInquirySchema = InquiryFormSchema.extend({
  /** The same for every try to send the same words, so they are stored once. */
  key: z.string().min(16).max(64),
});
export type SendInquiry = z.infer<typeof SendInquirySchema>;

export const InquiryReceivedSchema = z.object({ received: z.literal(true) });

/**
 * Whether the owner was told: `none` when there was nobody to tell, `waiting` before the
 * first try, `failing` while the tries go on, `sent` at the end.
 */
export const NoticeStateSchema = z.enum(['none', 'waiting', 'failing', 'sent']);
export type NoticeState = z.infer<typeof NoticeStateSchema>;

export const InquirySchema = InquiryFormSchema.extend({
  id: z.string(),
  createdAt: z.iso.datetime(),
  notice: NoticeStateSchema,
  /** Why the last try failed. */
  noticeError: z.string().nullable(),
});
export type Inquiry = z.infer<typeof InquirySchema>;

export const InquiryPageSchema = z.object({
  items: z.array(InquirySchema),
  total: z.number().int().nonnegative(),
});
export type InquiryPage = z.infer<typeof InquiryPageSchema>;
