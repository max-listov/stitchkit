import { createContractFactory } from 'stitchkit';
import { InquiryReceivedSchema, SendInquirySchema } from './schema';

const { defineContract } = createContractFactory<'public'>().configure({
  toolExposure: { default: ['HTTP'] },
});

/** What the page may ask of the server. */
export const inquiriesContract = defineContract(
  { prefix: 'inquiries', scope: 'public' },
  {
    send: {
      method: 'POST',
      path: '/',
      desc: 'Send an inquiry to the owner of the site',
      effect: 'write',
      input: SendInquirySchema,
      output: InquiryReceivedSchema,
    },
  },
);
