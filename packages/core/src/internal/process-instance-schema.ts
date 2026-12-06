import { z } from 'zod';

/**
 * Identity of one running process (boot id, PID namespace, start tick); a bare PID can be
 * reused, this triple cannot.
 */
export const ProcessInstanceSchema = z
  .object({
    platform: z.enum(['linux', 'darwin']),
    bootId: z.string().min(1),
    namespace: z.string().min(1),
    startId: z.string().regex(/^\d+$/),
  })
  .strict();
/**
 * A process identity to store next to its PID, so a later check can tell the same process from
 * a reused PID.
 */
export type ProcessInstance = z.infer<typeof ProcessInstanceSchema>;
