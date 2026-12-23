import { createContractFactory } from 'stitchkit';
import { SystemStatusSchema } from '../schemas/system';

const { defineContract } = createContractFactory<'public'>().configure({
  toolExposure: { default: ['HTTP'] },
});

export const systemContract = defineContract(
  { prefix: 'system', scope: 'public' },
  {
    status: {
      method: 'GET',
      path: '/status',
      desc: 'Read application readiness',
      output: SystemStatusSchema,
    },
  },
);
