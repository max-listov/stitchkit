import type { z } from 'zod';
import { ProgramRegistrationSchema } from '../products/registration';

/**
 * The file of a program as its host reads it. A program that only has a name and a command needs no
 * more. One that answers on a socket says which contract it speaks, or it is not asked anything.
 */
export const ProgramDeclarationSchema = ProgramRegistrationSchema.refine(
  (one) => one.socket === undefined || one.contract !== undefined,
  {
    message: 'A program with a socket says which contract it speaks',
    path: ['contract'],
  },
);
/** The file of a program as its host reads it. */
export type ProgramDeclaration = z.output<typeof ProgramDeclarationSchema>;
