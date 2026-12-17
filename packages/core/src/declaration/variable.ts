/**
 * The variables of a project declaration's `env.variables`: name, shape,
 * whether a deployment must supply it, whether its value is secret, enum
 * members. Names and shapes only — never a value.
 */
import { z } from 'zod';
import { BindingVariableSchema } from './declaration';
import { refuseMachineNames } from './machine-names';

/**
 * The value shapes a declaration can describe without naming a value: `integer`
 * is a whole number, `number` any finite one.
 */
export const ProjectEnvShapeSchema = z.enum([
  'string',
  'integer',
  'number',
  'boolean',
  'url',
  'enum',
]);

const MembersSchema = z.array(refuseMachineNames('An enum member')(z.string().min(1))).min(1);

/**
 * `members` is required for `enum` and forbidden otherwise: a reader without a
 * TypeScript runtime learns nothing from "one of an unnamed set", which is the
 * only thing the list exists to tell it.
 */
function membersMatchShape(value: { shape: string; members?: readonly string[] }): boolean {
  return (value.shape === 'enum') === (value.members !== undefined);
}

const MEMBERS_MATCH_SHAPE = 'An enum variable lists its members; every other shape has none';

/**
 * A variable a deployment must supply.
 *
 * `secret` says whether its value must never be shown — in a log, an error or a
 * report. It is stated for every variable: a reader left to guess from the name
 * masks too little or too much, and an absent answer would read as "not secret".
 */
export const ProjectEnvVariableSchema = z
  .object({
    name: BindingVariableSchema,
    shape: ProjectEnvShapeSchema,
    required: z.boolean(),
    secret: z.boolean(),
    members: MembersSchema.optional(),
  })
  .strict()
  .refine(membersMatchShape, MEMBERS_MATCH_SHAPE);

export type ProjectEnvVariable = z.infer<typeof ProjectEnvVariableSchema>;

/**
 * A variable of a version 1 declaration: no `secret`, and no `number` shape.
 * Read for one release only (`parseProjectDeclaration`), never written.
 */
export const ProjectEnvVariableVersion1Schema = z
  .object({
    name: BindingVariableSchema,
    shape: ProjectEnvShapeSchema.exclude(['number']),
    required: z.boolean(),
    members: MembersSchema.optional(),
  })
  .strict()
  .refine(membersMatchShape, MEMBERS_MATCH_SHAPE);
