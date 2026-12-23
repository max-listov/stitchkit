import { z } from 'zod';

/** `cp .env.example .env` leaves optional variables as `NAME=`: an empty value means "not set". */
const blankIsAbsent = (value: unknown) => (value === '' ? undefined : value);

const API_KEY_HINT =
  'OPENROUTER_API_KEY is required — create a key at https://openrouter.ai/settings/keys and put it in .env';

const EnvironmentSchema = z
  .object({
    OPENROUTER_API_KEY: z.preprocess(
      blankIsAbsent,
      z.string({ error: API_KEY_HINT }).min(1, API_KEY_HINT),
    ),
    OPENROUTER_MODEL: z.preprocess(blankIsAbsent, z.string().min(1).optional()),
  })
  .loose();

export interface AgentConfig {
  apiKey: string;
  preferredModelId?: string;
}

export function readAgentConfig(
  environment: Record<string, string | undefined>,
): AgentConfig {
  const result = EnvironmentSchema.safeParse(environment);
  if (!result.success) {
    const problems = result.error.issues.map((issue) =>
      issue.path.length > 0 && !issue.message.startsWith(String(issue.path[0]))
        ? `${issue.path.join('.')}: ${issue.message}`
        : issue.message,
    );
    throw new Error(`Invalid configuration:\n  ${problems.join('\n  ')}`);
  }
  const parsed = result.data;
  return {
    apiKey: parsed.OPENROUTER_API_KEY,
    ...(parsed.OPENROUTER_MODEL && { preferredModelId: parsed.OPENROUTER_MODEL }),
  };
}
