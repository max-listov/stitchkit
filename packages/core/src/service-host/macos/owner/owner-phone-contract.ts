import { z } from 'zod';
import { OwnerWordsSchema } from './owner-words';

/**
 * Stands before the bytes a phone signs, with a zero byte after it, so that a signature given for
 * something else never counts as an answer of the owner.
 */
export const OWNER_PHONE_SIGNED_AS = 'stitchkit/owner-ask/v1';

const NamedSchema = z.strictObject({
  /** What is compared. */
  id: z.string().min(1).max(200),
  /** What is shown. */
  name: z.string().min(1).max(200),
});

/**
 * What a phone shows and signs. The phone gets it as bytes and signs those bytes: nobody on the way
 * reads them and writes them anew.
 */
export const OwnerChallengeSchema = z.strictObject({
  v: z.literal(1),
  purpose: z.literal('allow'),
  /** The bundle identifier of the app that checks the signature. */
  program: NamedSchema,
  machine: NamedSchema,
  ask: z.uuid(),
  nonce: z.base64().length(44),
  ...OwnerWordsSchema.shape,
  /** SHA-256 of what will be carried out. */
  content: z.hash('sha256'),
  expiresAt: z.iso.datetime(),
});

/** What a phone shows and signs. */
export type MacosOwnerChallenge = z.infer<typeof OwnerChallengeSchema>;

/** The answer of a phone, for the input of the operation that allows something. */
export const macosOwnerProofSchema = z
  .strictObject({
    ask: z.uuid(),
    /** SHA-256 of the public key of the phone. */
    keyId: z.hash('sha256'),
    /** ECDSA over P-256 with SHA-256, as the 64 bytes `r` and `s`. */
    signature: z.base64().length(88),
  })
  .meta({ id: 'OwnerProof' });

/** The answer of a phone. */
export type MacosOwnerProof = z.infer<typeof macosOwnerProofSchema>;

/** What a phone shows and signs, on its way there: the output of the operation that gives it out. */
export const macosOwnerPhoneChallengeSchema = z
  .strictObject({
    /** Names the challenge; the proof of the phone carries it. */
    ask: z.uuid(),
    /** The bytes a phone shows and signs, as base64. Carry them as they are. */
    challenge: z.base64(),
    expiresAt: z.iso.datetime(),
  })
  .meta({ id: 'OwnerPhoneChallenge' });

/** What a phone shows and signs, on its way there. */
export type MacosOwnerPhoneChallenge = z.infer<typeof macosOwnerPhoneChallengeSchema>;

/**
 * What came of the signature of a phone. Only `confirmed` allows anything. `refused`: no phone that
 * the owner allowed has signed it. `changed`: what would be carried out is not what the phone showed.
 * `expired`: the challenge is too old, was used, or is unknown. `withdrawn`: the question was answered
 * in another way meanwhile, or whoever asked has left. `already-asked`: another call has the
 * signature of this challenge checked right now.
 */
export const macosOwnerPhoneDecisionSchema = z
  .enum(['confirmed', 'refused', 'changed', 'expired', 'withdrawn', 'already-asked'])
  .meta({ id: 'OwnerPhoneDecision' });

/** What came of the signature of a phone. */
export type MacosOwnerPhoneDecision = z.infer<typeof macosOwnerPhoneDecisionSchema>;

/** A signature the app has to check, beside the question it asks at the Mac. */
export const OwnerPhoneCheckSchema = macosOwnerProofSchema
  .omit({ ask: true })
  .extend({
    /** Names this check, and `answer` answers it. */
    id: z.uuid(),
    /** The bytes the phone signed. */
    challenge: z.base64(),
  })
  .meta({ id: 'OwnerPhoneCheck' });

/** A signature the app has to check. */
export type MacosOwnerPhoneCheck = z.infer<typeof OwnerPhoneCheckSchema>;
