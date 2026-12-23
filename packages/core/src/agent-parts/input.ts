import { z } from 'zod';

/**
 * Neutral structured user-input vocabulary shared by `agent-parts`, `tools`, and
 * `agent-runtime/browser` (`waiting-input` / `respond-input`). Peer-free and
 * browser-safe — imports only `zod`. → ADR 0351.
 */

/** One selectable option inside a structured user-input question. */
export const AgentInputOptionSchema = z.strictObject({
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string().min(1).optional(),
});
/** Selectable input option inferred from `AgentInputOptionSchema`. */
export type AgentInputOption = z.infer<typeof AgentInputOptionSchema>;

/** One structured question inside a `waiting-input` prompt. */
export const AgentInputQuestionSchema = z.strictObject({
  id: z.string().min(1),
  prompt: z.string().min(1),
  header: z.string().min(1).optional(),
  multiSelect: z.boolean().optional(),
  allowFreeText: z.boolean().optional(),
  secret: z.boolean().optional(),
  options: z.array(AgentInputOptionSchema).optional(),
});
/** Structured input question inferred from `AgentInputQuestionSchema`. */
export type AgentInputQuestion = z.infer<typeof AgentInputQuestionSchema>;

/** Strict answer payload submitted for a pending interactive input request. */
export const AgentInputAnswerSchema = z.strictObject({
  text: z.string().optional(),
  answers: z
    .record(z.string().min(1), z.union([z.string(), z.array(z.string())]))
    .optional(),
  cancelled: z.boolean().optional(),
});
/** Structured user-input answer inferred from `AgentInputAnswerSchema`. */
export type AgentInputAnswer = z.infer<typeof AgentInputAnswerSchema>;

/**
 * Structured user-input prompt returned by `AgentTool.needsInput` to pause a durable
 * cloud run in `waiting-input`.
 *
 * Refuses duplicate question/option IDs, empty `options: []` without `allowFreeText: true`,
 * and `secret: true` (cloud `tool-input-response` persists answers as durable JSON in
 * snapshots and archives — never collect credentials through durable message parts). → ADR 0351.
 */
export const AgentToolInputPromptSchema = z
  .strictObject({
    prompt: z.string().refine((value) => value.trim().length > 0, {
      message: 'Input prompt must not be blank',
    }),
    questions: z.array(AgentInputQuestionSchema).optional(),
  })
  .superRefine((value, ctx) => {
    if (!value.questions) return;
    const questionIds = new Set<string>();
    for (let index = 0; index < value.questions.length; index += 1) {
      const question = value.questions[index];
      if (!question) continue;
      if (questionIds.has(question.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['questions', index, 'id'],
          message: `Duplicate input question id "${question.id}"`,
        });
      }
      questionIds.add(question.id);
      if (question.secret === true) {
        ctx.addIssue({
          code: 'custom',
          path: ['questions', index, 'secret'],
          message: `Secret question "${question.id}" cannot be persisted in durable tool-input messages`,
        });
      }
      if (question.options !== undefined) {
        if (question.options.length === 0 && question.allowFreeText !== true) {
          ctx.addIssue({
            code: 'custom',
            path: ['questions', index, 'options'],
            message: `Input question "${question.id}" declares empty options without allowFreeText`,
          });
        }
        const optionIds = new Set<string>();
        for (let optIndex = 0; optIndex < question.options.length; optIndex += 1) {
          const option = question.options[optIndex];
          if (!option) continue;
          if (optionIds.has(option.id)) {
            ctx.addIssue({
              code: 'custom',
              path: ['questions', index, 'options', optIndex, 'id'],
              message: `Duplicate option id "${option.id}" on question "${question.id}"`,
            });
          }
          optionIds.add(option.id);
        }
      }
    }
  });

/** Structured prompt returned by `AgentTool.needsInput`. */
export type AgentToolInputPrompt = z.infer<typeof AgentToolInputPromptSchema>;

export type AgentInputAnswerValidationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string };

/**
 * Validate a parsed `AgentInputAnswer` against its originating `AgentToolInputPrompt`.
 * Error messages never echo raw submitted answer values.
 */
export function validateAgentInputAnswer(
  prompt: AgentToolInputPrompt,
  answer: AgentInputAnswer,
): AgentInputAnswerValidationResult {
  if (answer.cancelled === true) return { ok: true };
  const questions = prompt.questions ?? [];
  if (questions.length === 0) {
    if (answer.answers !== undefined && Object.keys(answer.answers).length > 0) {
      return {
        ok: false,
        message: 'Structured answers are not accepted for a free-text input prompt',
      };
    }
    if (answer.text === undefined || answer.text.trim().length === 0) {
      return { ok: false, message: 'Input answer must provide non-empty text' };
    }
    return { ok: true };
  }
  const answers = answer.answers;
  if (!answers) {
    return {
      ok: false,
      message: 'Input answer must provide answers for all declared questions',
    };
  }
  const declaredIds = new Set(questions.map((question) => question.id));
  for (const key of Object.keys(answers)) {
    if (!declaredIds.has(key)) {
      return { ok: false, message: 'Unknown question id in input answer' };
    }
  }
  for (const question of questions) {
    if (!Object.hasOwn(answers, question.id)) {
      return { ok: false, message: `Missing answer for question "${question.id}"` };
    }
    const raw = answers[question.id];
    const allowedOptions =
      question.options && question.options.length > 0 && question.allowFreeText !== true
        ? new Set(question.options.map((option) => option.id))
        : undefined;
    if (question.multiSelect === true) {
      if (!Array.isArray(raw) || raw.length === 0) {
        return {
          ok: false,
          message: `Multi-select question "${question.id}" requires a non-empty array of answers`,
        };
      }
      const seen = new Set<string>();
      for (const entry of raw) {
        if (entry.trim().length === 0) {
          return {
            ok: false,
            message: `Question "${question.id}" contains a blank answer entry`,
          };
        }
        if (seen.has(entry)) {
          return {
            ok: false,
            message: `Question "${question.id}" contains duplicate answer selections`,
          };
        }
        seen.add(entry);
        if (allowedOptions && !allowedOptions.has(entry)) {
          return {
            ok: false,
            message: `Question "${question.id}" received an undeclared option selection`,
          };
        }
      }
    } else {
      if (typeof raw !== 'string' || raw.trim().length === 0) {
        return {
          ok: false,
          message: `Question "${question.id}" requires a single non-empty string answer`,
        };
      }
      if (allowedOptions && !allowedOptions.has(raw)) {
        return {
          ok: false,
          message: `Question "${question.id}" received an undeclared option selection`,
        };
      }
    }
  }
  return { ok: true };
}
