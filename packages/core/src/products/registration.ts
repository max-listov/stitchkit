/**
 * What the file of a program says to whoever lists the programs of a machine: that it is here, and
 * the command that tells the rest. Its version, servers and keys are not in the file, because a file
 * goes out of date and `status --brief --json` does not.
 */
import { z } from 'zod';

/** The file of a program in the list of a machine. */
export const ProgramRegistrationSchema = z.looseObject({
  /** What people call it. */
  name: z.string().min(1),
  /** The program by its whole path, and what always goes with it. `status` and `shown` follow it. */
  command: z
    .array(z.string().min(1))
    .min(1)
    .refine(
      ([program]) => program?.startsWith('/'),
      'the program is named by its whole path',
    )
    .readonly(),
  /** The Unix socket of its service, for a program that has one. */
  socket: z.string().min(1).optional(),
  /** A small picture of it. */
  icon: z.string().min(1).optional(),
});
/** What a program says of itself in that list: its name and its command. */
export type ProgramRegistration = z.output<typeof ProgramRegistrationSchema>;
