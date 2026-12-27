import { z } from 'zod';

/** The project shapes, in the order help lists them. */
export const TemplateSchema = z.enum([
  'application',
  'agent',
  'telegram-bot',
  'local-service',
  'site',
]);
export type Template = z.infer<typeof TemplateSchema>;
const DEFAULT_TEMPLATE: Template = 'application';

/** Isolated runnable examples layered over the application template. */
export const ExampleSchema = z.enum(['showcase', 'repository']);
export type Example = z.infer<typeof ExampleSchema>;

/** Where the application keeps its data, in the order help and the question list them. */
export const DatabaseSchema = z.enum(['none', 'sqlite', 'postgres']);
export type Database = z.infer<typeof DatabaseSchema>;
export const DEFAULT_DATABASE: Database = 'sqlite';

/** An example is written for one database. */
export const EXAMPLE_DATABASE: Record<Example, Database> = {
  showcase: 'sqlite',
  repository: 'postgres',
};

/** Ready parts of an application, added at once or later. */
export const PartSchema = z.enum(['owner', 'inquiries']);
export type Part = z.infer<typeof PartSchema>;

/** The templates that can hold a part, and which ones. */
const PARTS_OF: Partial<Record<Template, readonly Part[]>> = {
  application: PartSchema.options,
  site: ['inquiries'],
};

export interface CliOptions {
  destination: string;
  install: boolean;
  template: Template;
  example?: Example;
  /** Absent when the template has no choice, or when nobody has made it yet. */
  database?: Database;
  displayName?: string;
  devkit: boolean;
  parts: Part[];
}

/** What `create-stitchkit add …` does to a project that already exists. */
export interface AddPartCommand {
  add: Part;
  project: string;
}

/** What `create-stitchkit devkit …` does to a project that already exists. */
export interface DevKitCommand {
  devkit: 'add' | 'remove';
  project: string;
}

const HELP = `Create a production-shaped StitchKit application.

Usage:
  bun create stitchkit <directory> [--template ${TemplateSchema.options.join('|')}] [--database ${DatabaseSchema.options.join('|')}] [--display-name "Product Name"] [--example ${ExampleSchema.options.join('|')}] [--with ${PartSchema.options.join(',')}] [--devkit] [--no-install]
  bunx create-stitchkit add <${PartSchema.options.join('|')}> [directory]
  bunx create-stitchkit devkit <add|remove> [directory]

The directory name becomes the project slug: lowercase letters, numbers and single hyphens.

Options:
  --no-install  Generate files without installing dependencies
  --devkit      Add StitchDevKit: strict code rules, a development stand, releases
  --template    Select the project shape (default: ${DEFAULT_TEMPLATE}):
                application    pages, an API, a socket and tools for agents
                agent          an agent in the terminal
                telegram-bot   a bot on long polling
                local-service  a service on one machine and its menu bar app
                site           ready pages in several languages, no server of its own
  --database    Where the application keeps its data (default: ${DEFAULT_DATABASE}):
                none      no database; pages, or data of another service
                sqlite    one file beside the application, nothing to install
                postgres  your PostgreSQL server, through Prisma
  --with        Ready parts, separated by commas; \`add\` brings one to a project that exists:
                owner      a page only the owner opens, with one password
                inquiries  a contact form, its list for the owner and a message about
                           a new one by Telegram, mail or to an address of yours;
                           also for --template site
  --example     Add an isolated runnable example (supported: ${ExampleSchema.options.join(', ')})
  --display-name  Set the initial public application name
  --help        Show this help

A project works without StitchDevKit. \`devkit add\` adds it to one that exists,
and \`devkit remove\` takes it out.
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

/** `--with owner,inquiries`, for a project that can hold them. */
function readParts(
  value: string | undefined,
  { template, example, database }: Pick<CliOptions, 'template' | 'example' | 'database'>,
): Part[] {
  if (value === undefined) return [];
  const possible = PARTS_OF[template];
  if (!possible)
    throw new Error('--with is only supported by the application and the site templates');
  if (example)
    throw new Error('An example is complete as it is: create it without --with.');
  const parts = value.split(',').map((name) => oneOf(PartSchema, '--part', name.trim()));
  const foreign = parts.find((part) => !possible.includes(part));
  if (foreign) throw new Error(`The ${template} template has no ${foreign} part.`);
  if (parts.includes('inquiries') && database === 'none')
    throw new Error(
      'The inquiries part keeps what it receives: choose --database sqlite or postgres.',
    );
  return parts;
}

export function parseOptions(
  args: string[],
): CliOptions | DevKitCommand | AddPartCommand | 'help' {
  if (args.includes('--help') || args.includes('-h')) return 'help';
  const [subject, action, project = '.', ...rest] = args;
  if (subject === 'devkit' && action !== undefined && !action.startsWith('-')) {
    if ((action !== 'add' && action !== 'remove') || rest.length > 0) {
      throw new Error('Usage: create-stitchkit devkit <add|remove> [directory]');
    }
    return { devkit: action, project };
  }
  if (subject === 'add' && action !== undefined && !action.startsWith('-')) {
    if (rest.length > 0)
      throw new Error(
        `Usage: create-stitchkit add <${PartSchema.options.join('|')}> [directory]`,
      );
    return { add: oneOf(PartSchema, '--part', action), project };
  }

  const unknown = args.filter(
    (arg) =>
      arg.startsWith('-') &&
      arg !== '--no-install' &&
      arg !== '--devkit' &&
      arg !== '--template' &&
      arg !== '--database' &&
      arg !== '--example' &&
      arg !== '--with' &&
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
      ? DEFAULT_TEMPLATE
      : oneOf(TemplateSchema, '--template', templateValue);
  if (template !== 'application' && example !== undefined) {
    throw new Error('--example is only supported by the application template');
  }

  const databaseFlagIndex = args.indexOf('--database');
  const databaseValue =
    databaseFlagIndex === -1 ? undefined : args[databaseFlagIndex + 1];
  if (databaseFlagIndex !== -1 && databaseValue === undefined) {
    throw new Error(
      `--database requires a value (one of: ${DatabaseSchema.options.join(', ')})`,
    );
  }
  const chosen =
    databaseValue === undefined
      ? undefined
      : oneOf(DatabaseSchema, '--database', databaseValue);
  if (template !== 'application' && chosen !== undefined) {
    throw new Error('--database is only supported by the application template');
  }
  if (
    example !== undefined &&
    chosen !== undefined &&
    chosen !== EXAMPLE_DATABASE[example]
  ) {
    throw new Error(
      `The ${example} example is written for ${EXAMPLE_DATABASE[example]}. Leave --database out, or create a project without the example.`,
    );
  }
  const database = example ? EXAMPLE_DATABASE[example] : chosen;

  const withFlagIndex = args.indexOf('--with');
  if (withFlagIndex !== -1 && args[withFlagIndex + 1] === undefined)
    throw new Error(`--with requires a value (${PartSchema.options.join(',')})`);

  const displayNameFlagIndex = args.indexOf('--display-name');
  const displayName =
    displayNameFlagIndex === -1 ? undefined : args[displayNameFlagIndex + 1];
  if (displayNameFlagIndex !== -1 && displayName === undefined) {
    throw new Error('--display-name requires a value');
  }

  const consumedExampleIndex = exampleFlagIndex === -1 ? -1 : exampleFlagIndex + 1;
  const consumedTemplateIndex = templateFlagIndex === -1 ? -1 : templateFlagIndex + 1;
  const consumedDatabaseIndex = databaseFlagIndex === -1 ? -1 : databaseFlagIndex + 1;
  const consumedDisplayNameIndex =
    displayNameFlagIndex === -1 ? -1 : displayNameFlagIndex + 1;
  const positionals = args.filter(
    (arg, index) =>
      !arg.startsWith('-') &&
      index !== consumedExampleIndex &&
      index !== consumedTemplateIndex &&
      index !== consumedDatabaseIndex &&
      (withFlagIndex === -1 || index !== withFlagIndex + 1) &&
      index !== consumedDisplayNameIndex,
  );
  if (positionals.length !== 1) {
    throw new Error('Exactly one destination directory is required');
  }
  const destination = positionals[0];
  if (destination === undefined) throw new Error('Destination directory is required');

  const install = !args.includes('--no-install');
  const devkit = args.includes('--devkit');
  if (devkit && !install) {
    throw new Error(
      '--devkit needs the dependencies. After `bun install`, run `bunx create-stitchkit devkit add` in the project.',
    );
  }

  const parts = readParts(withFlagIndex === -1 ? undefined : args[withFlagIndex + 1], {
    template,
    ...(example && { example }),
    ...(database && { database }),
  });

  return {
    destination,
    install,
    devkit,
    template,
    parts,
    ...(example && { example }),
    ...(database && { database }),
    ...(displayName && { displayName }),
  };
}
