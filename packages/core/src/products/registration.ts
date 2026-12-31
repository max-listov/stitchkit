/**
 * What the file of a program says to whoever lists the programs of a machine: that it is here, and
 * the command that tells the rest. Its version, servers and keys are not in the file, because a file
 * goes out of date and `status --brief --json` does not.
 */
import { z } from 'zod';

/**
 * The number of what a program with a socket and its host say to each other. `registerProgram` writes
 * it, so a host knows a program that speaks another one before it asks anything.
 */
export const PROGRAM_CONTRACT = 1;

const WordsSchema = z.array(z.string().min(1).max(64)).max(32).readonly();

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
  /** What the program and its host say to each other over that socket: `registerProgram` writes it. */
  contract: z.literal(PROGRAM_CONTRACT).optional(),
  /** A small picture of it. */
  icon: z.string().min(1).optional(),
  /** The bundle identifier of its app on a Mac, so that a person can type there after it was opened. */
  app: z
    .string()
    .max(255)
    .regex(/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/, 'a bundle identifier')
    .optional(),
  /** The service it works with, by a short name such as `telegram`: a host may know its colour and mark. */
  brand: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,39}$/, 'a short name in lower case')
    .optional(),
  /** The project it belongs to. */
  project: z.string().trim().min(1).max(256).optional(),
  /** What it can be asked besides, as words its host knows. A word nobody knows is no error. */
  tells: WordsSchema.optional(),
  /** The descriptor of a service of its own that tells such things. */
  service: z.string().min(1).optional(),
  /** What its socket can do, such as `pictures` or `ask.grant`. A word nobody knows is no error. */
  capabilities: WordsSchema.optional(),
});
/** What a program says of itself in that list: its name and its command. */
export type ProgramRegistration = z.output<typeof ProgramRegistrationSchema>;
