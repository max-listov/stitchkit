import { z } from 'zod';

export const SystemStatusSchema = z.object({
  /** `stopping` between the stop signal and the exit: a page can say so before it loses the server. */
  status: z.enum(['ok', 'stopping']),
});
export type SystemStatus = z.infer<typeof SystemStatusSchema>;
