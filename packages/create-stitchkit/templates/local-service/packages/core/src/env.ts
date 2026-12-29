import { z } from 'zod';

/** `.env.example` leaves optional variables as `NAME=`: an empty value means "not set". */
const blankIsAbsent = (value: unknown) => (value === '' ? undefined : value);

/** The variables `project.json` declares, parsed once when the service starts. */
export const EnvSchema = z.object({
  STATE_DIR: z.preprocess(
    blankIsAbsent,
    z.string().startsWith('/', 'STATE_DIR must be absolute').optional(),
  ),
  LOG_LEVEL: z.preprocess(
    blankIsAbsent,
    z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  ),
  LOG_FILE: z.preprocess(
    blankIsAbsent,
    z.string().startsWith('/', 'LOG_FILE must be absolute').optional(),
  ),
  OWNER_TEAM_ID: z.preprocess(
    blankIsAbsent,
    z
      .string()
      .regex(/^[A-Z0-9]{10}$/, 'OWNER_TEAM_ID is the ten characters of an Apple Team ID')
      .optional(),
  ),
});
export type Env = z.infer<typeof EnvSchema>;

/** Where a second copy keeps its state; the commands need nothing else of the service's variables. */
export const readStateDirectory = () =>
  EnvSchema.pick({ STATE_DIR: true }).parse(process.env).STATE_DIR;

/** What the place that started the service told it. */
export function readEnvironment() {
  return EnvSchema.parse(process.env);
}
