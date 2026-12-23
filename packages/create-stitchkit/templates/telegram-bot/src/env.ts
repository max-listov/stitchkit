import { z } from 'zod';

/** `cp .env.example .env` leaves optional variables as `NAME=`: an empty value means "not set". */
const blankIsAbsent = (value: unknown) => (value === '' ? undefined : value);

const BOT_TOKEN_HINT =
  'BOT_TOKEN is required — create a bot with @BotFather (https://t.me/BotFather) and put its token in .env';

/** The variables `project.json` declares, parsed once at the edge of the process. */
export const EnvSchema = z.object({
  BOT_TOKEN: z.preprocess(
    blankIsAbsent,
    z.string({ error: BOT_TOKEN_HINT }).min(1, BOT_TOKEN_HINT),
  ),
  LOG_LEVEL: z.preprocess(
    blankIsAbsent,
    z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  ),
  DATABASE_PATH: z.preprocess(
    blankIsAbsent,
    z.string().min(1).default('.data/bot.sqlite'),
  ),
  OPERATOR_CHAT_ID: z.preprocess(blankIsAbsent, z.coerce.number().int().optional()),
  BOT_API_URL: z.preprocess(blankIsAbsent, z.url().optional()),
  BOT_API_FILES_ROOT: z.preprocess(
    blankIsAbsent,
    z.string().startsWith('/', 'BOT_API_FILES_ROOT must be absolute').optional(),
  ),
});
export type Env = z.infer<typeof EnvSchema>;

export function readEnv(source: Record<string, string | undefined> = process.env): Env {
  const result = EnvSchema.safeParse(source);
  if (!result.success) {
    const problems = result.error.issues.map((issue) =>
      issue.path.length > 0 && !issue.message.startsWith(String(issue.path[0]))
        ? `${issue.path.join('.')}: ${issue.message}`
        : issue.message,
    );
    throw new Error(`Invalid configuration:\n  ${problems.join('\n  ')}`);
  }
  const env = result.data;
  if (env.BOT_API_URL && !env.BOT_API_FILES_ROOT) {
    throw new Error(
      'BOT_API_FILES_ROOT is required with BOT_API_URL: the bot reads its files from there',
    );
  }
  return env;
}
