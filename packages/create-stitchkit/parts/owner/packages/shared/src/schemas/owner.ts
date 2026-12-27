import { z } from 'zod';

/** A message is a key of `messages/*.json`, because the page speaks several languages. */
export const SignInSchema = z.object({
  password: z.string().min(1, 'passwordMissing').max(128, 'passwordWrong'),
});
export type SignIn = z.infer<typeof SignInSchema>;

export const OwnerSessionSchema = z.object({
  /** `no-password`: nobody can sign in until the owner has one. */
  state: z.enum(['signed-in', 'signed-out', 'no-password']),
});
export type OwnerSession = z.infer<typeof OwnerSessionSchema>;
