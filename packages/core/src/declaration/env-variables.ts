/**
 * An application's environment definition as `env.variables` of the project
 * declaration: name, shape, whether a deployment must supply it, whether its
 * value is secret, enum members. Names and shapes only — never a default or a
 * value. It reads the definition by its structure (`shape`, `secretNames()`),
 * not by importing `stitchkit/env`, so the declaration imports no other
 * framework part.
 */
import { z } from 'zod';
import { BindingVariableSchema } from './declaration';
import { type ProjectEnvVariable, ProjectEnvVariableSchema } from './variable';

const SHAPE_BY_JSON_TYPE: Readonly<Record<string, ProjectEnvVariable['shape']>> = {
  integer: 'integer',
  number: 'number',
  boolean: 'boolean',
};

/** What a variable's schema says, before its secrecy is added. */
type DescribedVariable = Omit<ProjectEnvVariable, 'secret'>;

const JsonPropertySchema = z.object({
  type: z.string().optional(),
  format: z.string().optional(),
  enum: z.array(z.unknown()).optional(),
  anyOf: z.array(z.unknown()).optional(),
  oneOf: z.array(z.unknown()).optional(),
});

const JsonObjectSchema = z.object({
  properties: z.record(z.string(), JsonPropertySchema),
  required: z.array(z.string()).optional(),
});

type JsonProperty = z.infer<typeof JsonPropertySchema>;

function refuse(name: string, reason: string): never {
  throw new TypeError(`Cannot declare ${name}: ${reason}`);
}

function describeVariable(
  name: string,
  property: JsonProperty,
  required: boolean,
): DescribedVariable {
  if (property.enum) {
    // A member is never stringified: `String(1)` would declare a value the
    // schema then rejects.
    const members = property.enum.filter((member) => typeof member === 'string');
    if (members.length !== property.enum.length) {
      refuse(
        name,
        'an enum member is not a string, and the declaration carries members as strings',
      );
    }
    return { name, shape: 'enum', required, members };
  }
  if (property.anyOf || property.oneOf) {
    refuse(name, 'a union has no single shape in the declaration');
  }
  if (property.format === 'uri') return { name, shape: 'url', required };
  if (property.type === undefined || property.type === 'string') {
    return { name, shape: 'string', required };
  }
  const shape = SHAPE_BY_JSON_TYPE[property.type];
  if (!shape) {
    // A reader acting on the wrong shape is worse off than one told the
    // variable cannot be described.
    refuse(name, `the declaration has no shape for JSON Schema type "${property.type}"`);
  }
  return { name, shape, required };
}

/**
 * The `env.variables` entries of an environment definition (`defineEnv(...)`), in the
 * order it declares them, each `secret` exactly when the definition lists it in
 * `secretNames()`; refuses, by name, a variable the declaration has no shape for.
 */
export function declareEnvVariables(environment: {
  readonly shape: Readonly<Record<string, z.ZodType>>;
  secretNames(): readonly string[];
}): ProjectEnvVariable[] {
  const { shape } = environment;
  const secret = new Set(environment.secretNames());
  for (const name of Object.keys(shape)) {
    if (!BindingVariableSchema.safeParse(name).success) {
      refuse(
        name,
        'a declared variable name starts with an upper-case letter, then upper-case letters, digits and underscores',
      );
    }
  }
  const json = JsonObjectSchema.parse(
    z.toJSONSchema(z.object({ ...shape }), { io: 'input', unrepresentable: 'any' }),
  );
  const required = new Set(json.required ?? []);
  return Object.keys(shape).map((name) => {
    const { members, ...described } = describeVariable(
      name,
      json.properties[name] ?? {},
      required.has(name),
    );
    const checked = ProjectEnvVariableSchema.safeParse({
      ...described,
      secret: secret.has(name),
      ...(members !== undefined && { members }),
    });
    if (!checked.success) {
      refuse(name, checked.error.issues.map((issue) => issue.message).join('; '));
    }
    return checked.data;
  });
}
