import { createContractFactory } from 'stitchkit';
import { z } from 'zod';
import {
  InquiryPageSchema,
  InquiryReceivedSchema,
  SendInquirySchema,
} from '../schemas/inquiries';

const { defineContract } = createContractFactory<'public' | 'owner'>().configure({
  toolExposure: { default: ['HTTP'] },
});

/** Where a page of the list begins. */
const InquiryListSchema = z.object({
  offset: z.coerce.number().int().nonnegative().default(0),
});

export const inquiriesContract = defineContract(
  { prefix: 'inquiries', scope: 'owner' },
  {
    send: {
      method: 'POST',
      path: '/',
      desc: 'Send an inquiry to the owner of the site',
      scope: 'public',
      effect: 'write',
      input: SendInquirySchema,
      output: InquiryReceivedSchema,
    },
    list: {
      method: 'GET',
      path: '/',
      desc: 'Read the inquiries, the newest first',
      input: InquiryListSchema,
      output: InquiryPageSchema,
    },
  },
);
