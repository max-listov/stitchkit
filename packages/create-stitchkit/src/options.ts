import { z } from 'zod';

/** The project shapes, in the order help lists them; the first is the default. */
export const TemplateSchema = z.enum([
  'application',
  'agent',
  'telegram-bot',
  'local-service',
]);
export type Template = z.infer<typeof TemplateSchema>;

/** Isolated runnable examples layered over the application template. */
export const ExampleSchema = z.enum(['repository']);

export interface CliOptions {
  destination: string;
  install: boolean;
  template: Template;
  example?: z.infer<typeof ExampleSchema>;
  displayName?: string;
}

const HELP = `Create a production-shaped StitchKit application.

Usage:
  bun create stitchkit <directory> [--template ${TemplateSchema.options.join('|')}] [--display-name "Product Name"] [--example ${ExampleSchema.options.join('|')}] [--no-install]

The directory name becomes the project slug: lowercase letters, numbers and single hyphens.

Options:
  --no-install  Generate files without installing dependencies
  --template    Select the project shape (default: ${TemplateSchema.options[0]})
  --example     Add an isolated runnable example (supported: ${ExampleSchema.options.join(', ')})
  --display-name  Set the initial public application name
  --help        Show this help
`;

export function helpText(): string {
  return HELP;
}

/** One closed value set, refused in one readable line that lists what it accepts. */
function oneOf<Value extends string>(
  schema: z.ZodEnum<{ [Key in Value]: Key }>,
  flag: string,
  value: string,
): Value {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new Error(
    `Unknown ${flag.slice(2)}: ${value} (choose one of: ${schema.options.join(', ')})`,
  );
}

export function parseOptions(args: string[]): CliOptions | 'help' {
  if (args.includes('--help') || args.includes('-h')) return 'help';

  const unknown = args.filter(
    (arg) =>
      arg.startsWith('-') &&
      arg !== '--no-install' &&
      arg !== '--template' &&
      arg !== '--example' &&
      arg !== '--display-name',
  );
  if (unknown.length > 0) {
    throw new Error(`Unknown option: ${unknown[0]} (run with --help for the options)`);
  }

  const exampleFlagIndex = args.indexOf('--example');
  const exampleValue = exampleFlagIndex === -1 ? undefined : args[exampleFlagIndex + 1];
  if (exampleFlagIndex !== -1 && exampleValue === undefined) {
    throw new Error(
      `--example requires a value (one of: ${ExampleSchema.options.join(', ')})`,
    );
  }
  const example =
    exampleValue === undefined
      ? undefined
      : oneOf(ExampleSchema, '--example', exampleValue);

  const templateFlagIndex = args.indexOf('--template');
  const templateValue =
    templateFlagIndex === -1 ? undefined : args[templateFlagIndex + 1];
  if (templateFlagIndex !== -1 && templateValue === undefined) {
    throw new Error(
      `--template requires a value (one of: ${TemplateSchema.options.join(', ')})`,
    );
  }
  const template =
    templateValue === undefined
      ? TemplateSchema.options[0]
      : oneOf(TemplateSchema, '--template', templateValue);
  if (template !== 'application' && example !== undefined) {
    throw new Error('--example is only supported by the application template');
  }

  const displayNameFlagIndex = args.indexOf('--display-name');
  const displayName =
    displayNameFlagIndex === -1 ? undefined : args[displayNameFlagIndex + 1];
  if (displayNameFlagIndex !== -1 && displayName === undefined) {
    throw new Error('--display-name requires a value');
  }

  const consumedExampleIndex = exampleFlagIndex === -1 ? -1 : exampleFlagIndex + 1;
  const consumedTemplateIndex = templateFlagIndex === -1 ? -1 : templateFlagIndex + 1;
  const consumedDisplayNameIndex =
    displayNameFlagIndex === -1 ? -1 : displayNameFlagIndex + 1;
  const positionals = args.filter(
    (arg, index) =>
      !arg.startsWith('-') &&
      index !== consumedExampleIndex &&
      index !== consumedTemplateIndex &&
      index !== consumedDisplayNameIndex,
  );
  if (positionals.length !== 1) {
    throw new Error('Exactly one destination directory is required');
  }
  const destination = positionals[0];
  if (destination === undefined) throw new Error('Destination directory is required');

  return {
    destination,
    install: !args.includes('--no-install'),
    template,
    ...(example && { example }),
    ...(displayName && { displayName }),
  };
}
