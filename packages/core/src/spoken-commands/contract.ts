/** The one contract of every product that takes spoken commands, so a reader needs one client for all. */
import { z } from 'zod';
import { type ContractDef, defineContract } from '../contract/define';
import {
  type DefinedErrors,
  defineErrors,
  type ErrorFactory,
} from '../contract/errors-factory';
import { liveFeedStream } from '../live/feed-contract';
import {
  SpokenAnswerSchema,
  SpokenManifestSchema,
  SpokenRevisionSchema,
  SpokenRunInputSchema,
} from './manifest';

const where = { command: z.string(), slot: z.string() };

const definitions = {
  SPOKEN_COMMAND_GONE: {
    status: 404,
    message: 'This command cannot be asked for now',
    details: z.object({ command: z.string() }),
  },
  SPOKEN_NAME_GONE: {
    status: 404,
    message: 'What was named is not there',
    details: z.object({ ...where, value: z.string() }),
  },
  SPOKEN_NUMBER_REFUSED: {
    status: 422,
    message: 'The number is not one that can be set',
    details: z.object({
      ...where,
      value: z.number(),
      min: z.number(),
      max: z.number(),
      step: z.number().optional(),
      unit: z.string(),
    }),
  },
  SPOKEN_NAMING_INVALID: {
    status: 400,
    message: 'What was named does not fit the command',
    details: z.object({
      ...where,
      problem: z.enum(['missing', 'unknown-slot', 'wrong-type', 'nothing-to-name']),
    }),
  },
} as const;

/**
 * Why a command was not carried out. The two that end in `GONE` say that the list the reader chose
 * from is old: read it again and ask the person anew.
 */
export const spokenErrors: DefinedErrors<typeof definitions> = defineErrors(definitions);

const { errors } = spokenErrors;

type Refusal<TCode extends keyof typeof definitions> = ErrorFactory<
  TCode,
  (typeof definitions)[TCode]
>;

// The types are written out: an inferred one is printed through the root entry of the package, whose
// declarations need `socket.io-client`, and a reader of spoken commands has none.
const refuses: readonly [
  Refusal<'SPOKEN_COMMAND_GONE'>,
  Refusal<'SPOKEN_NAME_GONE'>,
  Refusal<'SPOKEN_NUMBER_REFUSED'>,
  Refusal<'SPOKEN_NAMING_INVALID'>,
] = [
  errors.SPOKEN_COMMAND_GONE,
  errors.SPOKEN_NAME_GONE,
  errors.SPOKEN_NUMBER_REFUSED,
  errors.SPOKEN_NAMING_INVALID,
];

const endpoints = {
  list: {
    method: 'GET',
    path: '/commands',
    expose: ['HTTP'],
    effect: 'read',
    desc: 'The commands this product takes now, with the names that are there now',
    output: SpokenManifestSchema,
  },
  run: {
    method: 'POST',
    path: '/run',
    expose: ['HTTP'],
    effect: 'write',
    desc: 'Carry out one command and return what became of it, as a code with data and English text',
    input: SpokenRunInputSchema,
    output: SpokenAnswerSchema,
    refuses,
    // What a phone or a home cannot do has a code of theirs, and the person is to hear it.
    refusesOthers: true,
  },
  watch: {
    method: 'GET',
    path: '/watch',
    expose: ['HTTP'],
    effect: 'read',
    desc: 'The revision of the list, and each new one',
    stream: liveFeedStream({ state: SpokenRevisionSchema, change: SpokenRevisionSchema }),
  },
} as const;

/** The operations of `createSpokenCommandsContract`: `list`, `run` and `watch`. */
export type SpokenCommandsEndpoints = typeof endpoints;

/**
 * The contract a product serves and a reader calls: `spoken.list`, `spoken.run`, `spoken.watch`. The
 * prefix is the same everywhere; `scope` is the product's own rule of who may call. HTTP only: an
 * agent that holds the product's tools does not need its spoken commands beside them.
 */
export function createSpokenCommandsContract<TScope extends string>(config: {
  readonly scope: TScope;
}): ContractDef<SpokenCommandsEndpoints, TScope> {
  return defineContract({ prefix: 'spoken', scope: config.scope }, endpoints);
}
