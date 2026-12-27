import {
  type Database,
  DatabaseSchema,
  EXAMPLE_DATABASE,
  type Example,
  ExampleSchema,
} from '../packages/create-stitchkit/src/options';

export type StarterLaneMode = 'target' | 'head';
/** A clean application with each database, and each example. */
export type ApplicationVariant = Database | Example;
/** Another template, with a proof of its own: a site has no roles, no database and no socket. */
export const SITE = 'site';
export type StarterLaneVariant = ApplicationVariant | typeof SITE;
export const STARTER_LANE_VARIANTS: readonly StarterLaneVariant[] = [
  ...DatabaseSchema.options,
  ...ExampleSchema.options,
  SITE,
];
/** What a variant is made of, and how it is asked for on the command line. */
export function variantLayers(variant: ApplicationVariant): {
  database: Database;
  example?: Example;
  flags: string[];
} {
  const example = ExampleSchema.options.find((name) => name === variant);
  if (example)
    return {
      database: EXAMPLE_DATABASE[example],
      example,
      flags: ['--example', example],
    };
  const database = DatabaseSchema.parse(variant);
  return { database, flags: ['--database', database] };
}

export type StarterLaneBrowser = 'all' | 'chromium' | 'webkit';

/** What `playwright install` is told. */
export function browserEngines(browser: StarterLaneBrowser): string[] {
  return browser === 'all' ? ['chromium', 'webkit'] : [browser];
}

/** What `playwright test` of a generated project is told, so that it opens only this one. */
export function browserProjects(browser: StarterLaneBrowser): string[] {
  if (browser === 'chromium') return ['--project=chromium', '--project=mobile-chromium'];
  return browser === 'webkit' ? ['--project=webkit'] : [];
}

export interface StarterLaneOptions {
  mode: StarterLaneMode;
  variant: StarterLaneVariant;
  browser: StarterLaneBrowser;
  /**
   * Where a failed browser run leaves its Playwright results (traces included) before the
   * workspace is removed. Absent, a failure keeps nothing — the run is diagnosable only while
   * its workspace exists.
   */
  evidenceDir?: string;
}

function readNamedArgument(args: string[], name: string): string {
  const prefix = `--${name}=`;
  const matches = args.filter((argument) => argument.startsWith(prefix));
  if (matches.length !== 1) {
    throw new Error(`Expected exactly one ${prefix}<value> argument`);
  }
  const value = matches[0]?.slice(prefix.length);
  if (!value) throw new Error(`${prefix}<value> cannot be empty`);
  return value;
}

export function parseStarterLaneOptions(args: string[]): StarterLaneOptions {
  const unknown = args.filter(
    (argument) =>
      !argument.startsWith('--mode=') &&
      !argument.startsWith('--variant=') &&
      !argument.startsWith('--browser=') &&
      !argument.startsWith('--evidence-dir='),
  );
  if (unknown.length > 0) {
    throw new Error(`Unknown starter lane arguments: ${unknown.join(', ')}`);
  }

  const mode = readNamedArgument(args, 'mode');
  const requestedVariant = readNamedArgument(args, 'variant');
  const variant = STARTER_LANE_VARIANTS.find((name) => name === requestedVariant);
  const browser = readNamedArgument(args, 'browser');
  if (mode !== 'target' && mode !== 'head') {
    throw new Error(`Unknown starter lane mode: ${mode}`);
  }
  if (!variant) {
    throw new Error(`Unknown starter lane variant: ${requestedVariant}`);
  }
  if (browser !== 'all' && browser !== 'chromium' && browser !== 'webkit') {
    throw new Error(`Unknown starter lane browser: ${browser}`);
  }
  const evidence = args.filter((argument) => argument.startsWith('--evidence-dir='));
  if (evidence.length === 0) return { mode, variant, browser };
  const evidenceDir = readNamedArgument(args, 'evidence-dir');
  if (!evidenceDir.startsWith('/'))
    throw new Error(`--evidence-dir must be an absolute path: ${evidenceDir}`);
  return { mode, variant, browser, evidenceDir };
}
